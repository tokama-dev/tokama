// Settings > AI CLIs: each AI CLI Tokama knows, whether it is found and logged in, what its agents
// may do (permission rows read from the call itself), the switch for the person's own setup, and
// the exact call behind "Show the command". A list with a filter on the left, the selected CLI on
// the right. Engine text is rendered as React text only, never as HTML.
import type { AiCli, AiCliId, Setup } from "@tokama/core";
import { type ReactNode, useEffect, useState } from "react";
import type { ConnectionState, TokamaBridge } from "../../shared/bridge.js";
import { argLine, OWN_SETUP_BLOCK, OWN_SETUP_OFF, OWN_SETUP_OFF_LOGIN, ownSetupCost, PERMISSION_VARIANTS, permissionRows, stateLine, stateWords } from "./aiClisText.js";
import { AiCliExtraEnv } from "./AiCliExtraEnv.js";
import { AiSuggestionsBox } from "./AiSuggestionsBox.js";
import { useAiClis } from "./useAiClis.js";
import { INSTALL_LINKS } from "../tools.js";
import { BackendMark } from "../ui/agent.js";
import { Button } from "../ui/Button.js";
import { ExternalLink } from "../ui/ExternalLink.js";
import { StatusMark } from "../ui/status.js";
import { Switch } from "../ui/Switch.js";
import { ErrorRetry } from "../ui/ErrorRetry.js";
import { Placeholder } from "../ui/EmptyState.js";
import { LinkedText } from "../ui/LinkedText.js";

const TEXT = {
  heading: "AI CLIs",
  filter: "Filter CLIs",
  list: "AI CLIs",
  noMatch: "No CLI matches",
  loading: "Loading",
  starting: "Waiting for the engine",
  loadFailed: "Could not load the AI CLIs",
  checkAgain: "Check again",
  checking: "Checking…",
  login: "How to log in",
  label: "Label",
  launch: "Launch",
  launchHint: "The exact call Tokama starts, as text.",
  showCommand: "Show the command",
  hideCommand: "Hide the command",
  permissions: "Permissions",
  permissionsHint: "For a step that edits, runs commands and uses the web.",
  ownSetup: "Your own setup",
  inRepo: "in the repo: ",
  state: "State",
  useOwn: (name: string) => `Bring my ${name} setup`,
  setupFailed: "Could not save that.",
  note: "Tokama starts your AI CLI the way you would in that folder: with your settings, and with your access.",
  noteMore: "Tokama itself never commits to your branch, merges, pushes or opens a pull request without you. On Claude Code it also denies the plain commands git commit, git push, gh pr create and gh pr merge; a script can get around a deny rule, as it can when you run the CLI yourself. On every tool Tokama's own folder and the engine's socket folder stay closed. It never uses a skip-all-permissions flag.",
  command: "Command",
  commandHint: "Executable Tokama runs.",
  foundAt: "Found at",
  notFound: "Not found on the PATH Tokama passes to it.",
  headless: "Non-interactive args",
  headlessHint: "Run without a terminal and stream events Tokama can read: tool calls, usage, final result.",
  model: "Model arg",
  modelHint: "{model} is replaced with the agent's model.",
  permission: "Permission args",
  permissionHint: "The permissions above as the CLI reads them. Tokama never adds a skip-all-permissions flag.",
  instructions: "Instructions passed as",
  instructionsHint: "How the step's instructions reach the CLI.",
  promptVia: { stdin: "Step prompt: stdin", argument: "Step prompt: argument" },
  roleVia: "Agent role: argument",
  resume: "Answering a question",
  resumeHint: "What continues the session of an agent that asked a question, with your answer as the next message. {session} stands for the session id.",
  resumeNone: "none · starts a new session that is told the question and your answer",
  environment: "Environment and models",
  env: "Environment passed to the CLI",
  envHint: "Names only, never values. Everything else is dropped, including other API keys and SSH agent sockets, unless you add it below.",
  usedBy: "Used by",
  usedByNone: "No agent runs on this CLI.",
  unsupported: "Tokama cannot run this CLI yet.",
  inTokama: "In Tokama",
  howToInstall: (tool: string) => `How to install ${tool}`,
} as const;

export interface AiClisPageProps {
  readonly bridge: TokamaBridge;
  readonly connection: ConnectionState;
  readonly setup: Setup | undefined;
  /** Opened from a greyed "with AI" button: scroll to the AI suggestions box and focus its switch. */
  readonly focusSuggestions?: boolean;
  readonly onOpenPrivacy?: (() => void) | undefined;
}

export function AiClisPage({ bridge, connection, setup, focusSuggestions = false, onOpenPrivacy }: AiClisPageProps) {
  const { state, reload } = useAiClis(bridge, connection, setup);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const clis = state.status === "loaded" ? state.data.clis : [];
  const needle = query.trim().toLowerCase();
  const shown = clis.filter((cli) => needle === "" || cli.name.toLowerCase().includes(needle));
  const selected = shown.find((cli) => cli.cliId === selectedId) ?? shown[0];

  return (
    <section className="ai-clis" aria-label={TEXT.heading}>
      <div className="ai-clis-list-pane">
        <input type="text" className="ai-clis-filter" aria-label={TEXT.filter} placeholder="Filter CLIs…" value={query} onChange={(event) => setQuery(event.target.value)} />
        <Body state={state} connected={connection.status === "connected"} onRetry={reload} />
        {state.status === "loaded" && (
          <ul className="ai-clis-list" aria-label={TEXT.list}>
            {shown.map((cli) => {
              const words = stateWords(cli);
              return (
                <li key={cli.cliId}>
                  <Button variant="plain" className="ai-cli-row" aria-pressed={cli.cliId === selected?.cliId} onClick={() => setSelectedId(cli.cliId)}>
                    <span className="monogram mono" aria-hidden="true">
                      <BackendMark cliId={cli.cliId} size={16} />
                    </span>
                    <span className="ai-cli-row-name ellipsis">{cli.name}</span>
                    <span className="ai-cli-row-state" data-tone={words.tone} title={words.word} role="img" aria-label={words.word}>
                      {words.symbol}
                    </span>
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {state.status === "loaded" && shown.length === 0 && <Placeholder>{TEXT.noMatch}</Placeholder>}
      </div>
      <div className="ai-cli-detail">
        {selected === undefined ? null : (
          <>
            <p className="ai-clis-note">
              <b>{TEXT.note}</b> {TEXT.noteMore}
            </p>
            <Detail bridge={bridge} cli={selected} checking={state.status === "loaded" && state.checking} onCheck={reload} />
          </>
        )}
        <AiSuggestionsBox bridge={bridge} connection={connection} focusSwitch={focusSuggestions} onOpenPrivacy={onOpenPrivacy} />
      </div>
    </section>
  );
}

function Body({ state, connected, onRetry }: { readonly state: ReturnType<typeof useAiClis>["state"]; readonly connected: boolean; readonly onRetry: () => void }) {
  if (!connected) return <Placeholder>{TEXT.starting}</Placeholder>;
  if (state.status === "loading") return <Placeholder>{TEXT.loading}</Placeholder>;
  if (state.status === "loaded") return null;
  return <ErrorRetry title={TEXT.loadFailed} detail={state.message} onRetry={onRetry} />;
}

function Row({ label, hint, children, inline = false }: { readonly label: string; readonly hint?: ReactNode; readonly children: ReactNode; readonly inline?: boolean }) {
  return (
    <div className="ai-cli-row-field" data-inline={inline || undefined}>
      <div className="ai-cli-row-label">
        <h3>{label}</h3>
        {hint !== undefined && <p>{hint}</p>}
      </div>
      {children}
    </div>
  );
}

function Detail({ bridge, cli, checking, onCheck }: { readonly bridge: TokamaBridge; readonly cli: AiCli; readonly checking: boolean; readonly onCheck: () => void }) {
  const words = stateWords(cli);
  return (
    <article aria-label={cli.name}>
      <header className="ai-cli-head">
        <span className="ai-cli-head-icon mono" aria-hidden="true">
          <BackendMark cliId={cli.cliId} size={20} />
        </span>
        <div className="ai-cli-head-text">
          <h2 className="ellipsis">{cli.name}</h2>
          <p className="ai-cli-desc">{cli.description}</p>
          <p className="ai-cli-status">
            <span data-tone={words.tone}>
              <span aria-hidden="true">{words.symbol} </span>
              {words.word}
            </span>
            {cli.supported && cli.version !== undefined && <span className="ai-cli-version">{cli.version}</span>}
            {cli.supported && (
              <Button variant="plain" className="ai-cli-check" disabled={checking} onClick={onCheck}>
                {checking ? TEXT.checking : TEXT.checkAgain}
              </Button>
            )}
          </p>
          {cli.supported && cli.state === "not_logged_in" && (
            <p className="ai-cli-login">
              {TEXT.login}: run <code className="mono">{cli.loginCommand}</code> in a terminal, then check again.
            </p>
          )}
          {cli.supported && cli.state === "not_installed" && INSTALL_LINKS[cli.cliId] !== undefined && (
            <p className="ai-cli-install">
              <ExternalLink href={INSTALL_LINKS[cli.cliId]!}>{TEXT.howToInstall(cli.name)}</ExternalLink>
            </p>
          )}
          {cli.supported && cli.state !== "not_logged_in" && cli.message !== undefined && <p className="ai-cli-login"><LinkedText text={cli.message} /></p>}
        </div>
      </header>
      {cli.supported ? <Settings bridge={bridge} cli={cli} /> : <p className="ai-cli-unsupported">{TEXT.unsupported}</p>}
    </article>
  );
}

/** What each tool can do here, one line each: ✓ works, – not yet. */
type Can = { readonly mark: "passed" | "unknown"; readonly text: string };
const IN_TOKAMA: Readonly<Partial<Record<AiCliId, readonly Can[]>>> = {
  "claude-code": [
    { mark: "passed", text: "Runs steps: reads, edits, runs commands, web" },
    { mark: "passed", text: "Runs AI suggestions: Suggest with AI in Add repo (plain call: no tools, none of your setup)" },
  ],
  "codex-cli": [
    { mark: "passed", text: "Runs steps: reads, edits, runs commands, web" },
    { mark: "passed", text: "Runs AI suggestions: Suggest with AI in Add repo (read-only sandbox, network off, your config and rules not loaded; your own ~/.codex/AGENTS.md can still be read)" },
    { mark: "unknown", text: "Not yet: plan limits in Insights" },
  ],
};

function InTokama({ cliId }: { readonly cliId: AiCliId }) {
  const lines = IN_TOKAMA[cliId];
  if (lines === undefined) return null;
  return (
    <div className="ai-cli-row-field ai-cli-can">
      <div className="ai-cli-row-label">
        <h3>{TEXT.inTokama}</h3>
      </div>
      <ul className="ai-cli-can-list" aria-label={TEXT.inTokama}>
        {lines.map((line) => (
          <li key={line.text}>
            <span className="ai-cli-can-mark"><StatusMark status={line.mark} /></span>
            <span>{line.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function OwnSetupSwitch({ bridge, cli }: { readonly bridge: TokamaBridge; readonly cli: Extract<AiCli, { supported: true }> }) {
  // What was just saved, until the list is read again and carries it.
  const [saved, setSaved] = useState<boolean | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<string | undefined>(undefined);
  useEffect(() => setSaved(undefined), [cli.ownSetup]);
  const on = saved ?? cli.ownSetup;
  const flip = async () => {
    setPending(true);
    setFailed(undefined);
    const reply = await bridge.command({ type: "set_ai_cli_own_setup", cliId: cli.cliId, ownSetup: !on }).catch((error: unknown) => ({ ok: false as const, error: { code: "bridge_error", message: String(error) } }));
    setPending(false);
    if (reply.ok) setSaved(!on);
    else setFailed(reply.error.message);
  };
  return (
    <div className="ai-cli-setup">
      <Switch label={TEXT.useOwn(cli.name)} on={on} pending={pending} onFlip={() => void flip()} />
      <p className="ai-cli-setup-cost">{ownSetupCost(cli.cliId, cli.ownSetupTokens)}</p>
      <p className="ai-cli-setup-off">{OWN_SETUP_OFF}</p>
      {!on && <p className="ai-cli-setup-off">{OWN_SETUP_OFF_LOGIN}</p>}
      {failed !== undefined && (
        <p className="ai-cli-setup-failed" role="alert">
          <StatusMark status="failed" /> {TEXT.setupFailed} {failed}
        </p>
      )}
    </div>
  );
}

function Permissions({ bridge, cli }: { readonly bridge: TokamaBridge; readonly cli: Extract<AiCli, { supported: true }> }) {
  const variants = PERMISSION_VARIANTS[cli.cliId];
  return (
    <>
      <h3 className="ai-cli-section">{TEXT.permissions}</h3>
      <p className="ai-cli-perm-hint">{TEXT.permissionsHint}</p>
      <dl className="ai-cli-perm" aria-label={TEXT.permissions}>
        {permissionRows(cli).map((row) => (
          <div key={row.key} className="ai-cli-perm-row">
            <dt>{row.label}</dt>
            <dd>
              {row.key === "setup" ? (
                <>
                  {row.text}
                  {row.mono !== undefined && (
                    <>
                      {" · "}
                      <code className="mono">{row.mono}</code>
                    </>
                  )}
                </>
              ) : (
                <>
                  {row.mono !== undefined && (
                    <>
                      <code className="mono">{row.mono}</code>{" "}
                    </>
                  )}
                  {row.text}
                </>
              )}
              {row.key === "setup" && <OwnSetupSwitch bridge={bridge} cli={cli} />}
            </dd>
          </div>
        ))}
      </dl>
      {variants !== undefined && <p className="ai-cli-perm-hint">{variants}</p>}
    </>
  );
}

function OwnSetup({ cli }: { readonly cli: Extract<AiCli, { supported: true }> }) {
  const block = OWN_SETUP_BLOCK[cli.cliId];
  if (block === undefined) return null;
  return (
    <div className="ai-cli-row-field ai-cli-own">
      <div className="ai-cli-row-label">
        <h3>{TEXT.ownSetup}</h3>
      </div>
      <p className="ai-cli-value mono">{[...cli.ownSetupPaths, ...block.repo.map((path) => `${TEXT.inRepo}${path}`)].join(" · ")}</p>
      {block.notes.map((note) => (
        <p key={note} className="ai-cli-own-note">
          {note}
        </p>
      ))}
    </div>
  );
}

function Settings({ bridge, cli }: { readonly bridge: TokamaBridge; readonly cli: Extract<AiCli, { supported: true }> }) {
  const [showCommand, setShowCommand] = useState(false);
  return (
    <>
      <InTokama cliId={cli.cliId} />
      <OwnSetup cli={cli} />
      <Row label={TEXT.label}>
        <p className="ai-cli-value">{cli.name}</p>
      </Row>
      <Permissions bridge={bridge} cli={cli} />
      <Row label={TEXT.state}>
        <p className="ai-cli-value">{stateLine(cli.state)}</p>
      </Row>
      <Button variant="link" className="ai-cli-show" aria-expanded={showCommand} onClick={() => setShowCommand(!showCommand)}>
        <span aria-hidden="true">{showCommand ? "▾" : "▸"} </span>
        {showCommand ? TEXT.hideCommand : TEXT.showCommand}
      </Button>
      {showCommand && (
        <>
          <h3 className="ai-cli-section">{TEXT.launch}</h3>
          <p className="ai-cli-perm-hint">{TEXT.launchHint}</p>
          <Row
            label={TEXT.command}
            hint={
              <>
                {TEXT.commandHint} {cli.path === undefined ? TEXT.notFound : <>{TEXT.foundAt} <code className="mono">{cli.path}</code>.</>}
              </>
            }
          >
            <p className="ai-cli-value mono">{cli.command}</p>
          </Row>
          <Row label={TEXT.headless} hint={TEXT.headlessHint}>
            <p className="ai-cli-value mono">{argLine(cli.headlessArgs)}</p>
          </Row>
          <Row label={TEXT.model} hint={TEXT.modelHint}>
            <p className="ai-cli-value mono">{argLine(cli.modelArgs)}</p>
          </Row>
          <Row label={TEXT.permission} hint={TEXT.permissionHint}>
            <p className="ai-cli-value mono">{argLine(cli.permissionArgs)}</p>
          </Row>
          <Row label={TEXT.resume} hint={TEXT.resumeHint}>
            <p className="ai-cli-value mono">{cli.resumeArgs.length === 0 ? TEXT.resumeNone : argLine(cli.resumeArgs)}</p>
          </Row>
          <Row label={TEXT.instructions} hint={TEXT.instructionsHint} inline>
            <div className="ai-cli-value ai-cli-instructions">
              <p>{TEXT.promptVia[cli.promptVia]}</p>
              <p>
                {TEXT.roleVia} <span className="mono">{argLine(cli.roleArgs)}</span>
              </p>
            </div>
          </Row>
        </>
      )}
      <h3 className="ai-cli-section">{TEXT.environment}</h3>
      <Row label={TEXT.env} hint={TEXT.envHint}>
        <div className="ai-cli-env-block">
          <ul className="ai-cli-env mono" aria-label={TEXT.env}>
            {cli.envNames.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
          <AiCliExtraEnv bridge={bridge} cli={cli} />
        </div>
      </Row>
      <Row label={TEXT.usedBy}>
        <p className="ai-cli-value">{cli.usedBy.length === 0 ? TEXT.usedByNone : cli.usedBy.join(" · ")}</p>
      </Row>
    </>
  );
}
