// Settings > AI CLIs, read-only: each AI CLI Tokama knows, whether it is found and logged in, and
// what Tokama runs for it (arguments, how instructions are passed, environment variable names).
// A list with a filter on the left, the selected CLI on the right. Engine text is rendered as React
// text only, never as HTML.
import type { AiCli, AiCliId, Setup } from "@tokama/core";
import { type ReactNode, useState } from "react";
import type { ConnectionState, TokamaBridge } from "../../shared/bridge.js";
import { argLine, stateWords } from "./aiClisText.js";
import { useAiClis } from "./useAiClis.js";
import { INSTALL_LINKS } from "../tools.js";
import { BackendMark } from "../ui/agent.js";
import { Button } from "../ui/Button.js";
import { CodexNote } from "../ui/CodexNote.js";
import { ExternalLink } from "../ui/ExternalLink.js";
import { StatusMark } from "../ui/status.js";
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
  command: "Command",
  commandHint: "Executable Tokama runs.",
  foundAt: "Found at",
  notFound: "Not found on the PATH Tokama passes to it.",
  headless: "Non-interactive args",
  headlessHint: "Run without a terminal and stream events Tokama can read: tool calls, usage, final result.",
  model: "Model arg",
  modelHint: "{model} is replaced with the agent's model.",
  permission: "Permission args",
  permissionHint: "Shown for a read-only step; a step that edits, runs commands or uses the web adds tools and rules. Tokama never adds a skip-all-permissions flag.",
  instructions: "Instructions passed as",
  instructionsHint: "How the step's instructions reach the CLI.",
  promptVia: { stdin: "Step prompt: stdin", argument: "Step prompt: argument" },
  roleVia: "Agent role: argument",
  environment: "Environment and models",
  env: "Environment passed to the CLI",
  envHint: "Names only, never values. Everything else is dropped, including other API keys and SSH agent sockets.",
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
}

export function AiClisPage({ bridge, connection, setup }: AiClisPageProps) {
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
      <div className="ai-cli-detail">{selected === undefined ? null : <Detail cli={selected} checking={state.status === "loaded" && state.checking} onCheck={reload} />}</div>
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

function Detail({ cli, checking, onCheck }: { readonly cli: AiCli; readonly checking: boolean; readonly onCheck: () => void }) {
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
      {cli.supported ? <Settings cli={cli} /> : <p className="ai-cli-unsupported">{TEXT.unsupported}</p>}
    </article>
  );
}

/** What each tool can do here, one line each: ✓ works, ! works with a difference the engineer should know, – not yet. */
type Can = { readonly mark: "passed" | "warning" | "unknown"; readonly text: string };
const IN_TOKAMA: Readonly<Partial<Record<AiCliId, readonly Can[]>>> = {
  "claude-code": [
    { mark: "passed", text: "Runs workflow steps: read-only and edit." },
    { mark: "passed", text: "Holds an agent to its list of commands." },
    { mark: "passed", text: "Runs helpers: Suggest with AI in Add repo." },
  ],
  "codex-cli": [
    { mark: "passed", text: "Runs workflow steps: read-only and edit." },
    { mark: "warning", text: "An edit step runs any command and can read files outside the worktree, and its commands have no network." },
    { mark: "unknown", text: "Not yet: agents with a list of commands, helpers (Suggest with AI), plan limits in Insights." },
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
            <span className="ai-cli-can-mark">{line.mark === "warning" ? <CodexNote agent="an agent" /> : <StatusMark status={line.mark} />}</span>
            <span>{line.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Settings({ cli }: { readonly cli: Extract<AiCli, { supported: true }> }) {
  return (
    <>
      <InTokama cliId={cli.cliId} />
      <Row label={TEXT.label}>
        <p className="ai-cli-value">{cli.name}</p>
      </Row>
      <h3 className="ai-cli-section">{TEXT.launch}</h3>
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
      <Row label={TEXT.instructions} hint={TEXT.instructionsHint} inline>
        <div className="ai-cli-value ai-cli-instructions">
          <p>{TEXT.promptVia[cli.promptVia]}</p>
          <p>
            {TEXT.roleVia} <span className="mono">{argLine(cli.roleArgs)}</span>
          </p>
        </div>
      </Row>
      <h3 className="ai-cli-section">{TEXT.environment}</h3>
      <Row label={TEXT.env} hint={TEXT.envHint}>
        <ul className="ai-cli-env mono" aria-label={TEXT.env}>
          {cli.envNames.map((name) => (
            <li key={name}>{name}</li>
          ))}
        </ul>
      </Row>
      <Row label={TEXT.usedBy}>
        <p className="ai-cli-value">{cli.usedBy.length === 0 ? TEXT.usedByNone : cli.usedBy.join(" · ")}</p>
      </Row>
    </>
  );
}
