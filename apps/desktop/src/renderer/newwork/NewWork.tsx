// The New work input, floating at the bottom of the main area. A single line until it is focused;
// then it expands upward with the Workflow and Repos dropdowns, what the workflow uses, its steps
// on one line, the commands it runs on this machine, its warnings and Start (Cmd or Ctrl and Enter). Start sends `start_item` and
// hands the new item's id up. Engine text (names, error messages) renders as React text only.
import type { ItemRecord, Setup } from "@tokama/core";
import { type FormEvent, type KeyboardEvent, type Ref, useEffect, useId, useImperativeHandle, useRef, useState } from "react";
import { BRIDGE_ERROR_CODES, type TokamaBridge } from "../../shared/bridge.js";
import { ASK_ID, commandsOf, inputsReason, inputsToSend, KIND_GROUPS, MAX_READS, missing, missingInputs, namedIn, needsRepo, noChecks, noteOf, readChoices, readerOf, readFacts, readsAllowed, repoMode, reposFor, runsCommands, stepSegments, toolProblems, toolsMissing, wayOut } from "./needs.js";
import { InputField } from "./InputField.js";
import { Picker } from "./Picker.js";
import { useCommitChoice } from "./useCommitChoice.js";
import { useSuggestion } from "./useSuggestion.js";
import { type AgentTarget, CODEX_SHELL_WARNING } from "../settings/describe.js";
import { toolName } from "../tools.js";
import { Button } from "../ui/Button.js";
import { ToolMark } from "../ui/agent.js";
import { Switch } from "../ui/Switch.js";
import { ToolProblemLine } from "../ui/ToolProblem.js";
import { markOf, StatusMark } from "../ui/status.js";
import { Pill } from "../ui/Pill.js";
import { PlugIcon } from "../ui/icons.js";
import { connectionLines } from "../connections.js";

const TEXT = {
  form: "New work",
  describe: "Describe a task or paste an alert",
  sampleLabel: "What should change? This is a sample: keep it or type your own.",
  sampleHint: "Runs on its own branch. Nothing is merged until you say so.",
  whatHappened: "What happened?",
  repo: "Repo",
  noRepoNeeded: "No repo needed",
  addRepoToRead: "Add a repo to read…",
  connections: "Connections",
  connectionNotReady: "A connection is not ready",
  openConnections: "Open Connections",
  placeholder: "Describe a task, ask a question or paste an alert…",
  collapse: "Collapse",
  workflow: "Workflow",
  chooseWorkflow: "Choose…",
  searchWorkflows: "Search workflows",
  suggested: "suggested",
  repos: "Repos",
  searchRepos: "Search repos",
  optional: "none (optional)",
  chooseRepos: "Choose…",
  repoCount: (count: number) => `${count} repos`,
  alsoRead: "Also read",
  searchAlsoRead: "Find a repo",
  alsoReadTitle: `Also read · up to ${MAX_READS}`,
  alsoReadNone: "none",
  alsoReadOff: "off",
  alsoReadCount: (count: number) => (count === 1 ? "1 repo" : `${count} repos`),
  picked: (count: number) => `${count} of ${MAX_READS} picked`,
  readOnly: "read-only",
  mainNotListed: (name: string) => `The main repo, ${name}, is not in this list.`,
  mainRepo: "main repo",
  alsoReadPart: "also read",
  changes: "Changes",
  removeRead: (name: string) => `Remove ${name}`,
  fixInSettings: "Settings › Repos",
  fixFolder: "Fix in Settings › Repos",
  removeAndStart: (count: number) => `Remove and start with ${count} ${count === 1 ? "repo" : "repos"}`,
  readsOff: (name: string, changesCode: boolean) => `Also read is for workflows that only read. ${name} ${changesCode ? "changes code, and " : ""}works in one repo.`,
  notRead: (names: string) => `${names} will not be read. Switching back to a workflow that only reads brings them back.`,
  steps: "Steps",
  runs: "Runs on your machine",
  runsAsYou: "Runs as you: commands use your access to files, tools and the network, like the AI CLI itself.",
  warning: "Warning",
  start: "Start",
  starting: "Starting…",
  notConnected: "Not connected to the engine. Try again when it is back.",
  failed: (message: string) => `Could not start the work: ${message}`,
  instead: (name: string) => `${name} lets you review the diff yourself instead.`,
  switchTo: (name: string) => `Use ${name}`,
  commitSwitch: "Commit by itself when the checks pass",
  noChecksNote: (repo: string) => `${repo} has no checks: switched on, it commits right after the builder.`,
  question: (name: string) => `Reads like a question. ${name} answers it and changes no file.`,
} as const;

/** macOS uses Cmd for shortcuts, other systems Ctrl. */
export const isMac = (): boolean => typeof navigator !== "undefined" && /mac/i.test(navigator.platform);
/** The longest text `start_item` accepts. */
const MAX_TEXT = 4000;

export interface NewWorkHandle {
  /**
   * Expands the input, focuses it, and fills the workflow, the repo and the text when given. A
   * given text comes selected, so typing replaces it. Nothing starts until the user presses Start.
   */
  open(prefill?: NewWorkPrefill): void;
}

export interface NewWorkPrefill {
  readonly workflowId?: string;
  readonly repoId?: string;
  readonly text?: string;
  /** The text is not a sample the user may keep or replace (an answer to carry on from): the box does not say so. */
  readonly sample?: false;
  /** The work spans several repos (an answer that read more than one): Repo starts empty, not as the open list's repo. */
  readonly noRepo?: true;
}

export interface NewWorkProps {
  readonly bridge: TokamaBridge;
  readonly setup: Setup;
  readonly ref?: Ref<NewWorkHandle>;
  /** The repo whose list is open: chosen until the user picks repos themselves. */
  readonly repoId?: string | undefined;
  /** The engine accepted the work: what the new item is and where it belongs. */
  readonly onStarted: (itemId: string, started: Pick<ItemRecord, "workflowId" | "repoIds">) => void;
  /** "Fix in Settings › Repos": a repo to read has no folder now. */
  readonly onOpenRepos?: (() => void) | undefined;
  /** What the form held when it last went away (Settings replaces the page): it opens with it again. */
  readonly draft?: NewWorkDraft | undefined;
  /** Hears the form's draft when it goes away: undefined when it held nothing. */
  readonly onDraft?: ((draft: NewWorkDraft | undefined) => void) | undefined;
  /** Opens an agent in Settings › Agents: where a missing tool is changed. */
  readonly onOpenAgent?: ((agent: AgentTarget) => void) | undefined;
  /** "Open Connections": a connection of the workflow is not ready, and Settings › Connections is where it is fixed. */
  readonly onOpenConnections?: (() => void) | undefined;
}

/** The values typed into the workflow's inputs, with the workflow they belong to: another workflow has other inputs. */
export interface InputValues {
  readonly workflowId: string;
  readonly values: Readonly<Record<string, string>>;
}

/** The form's own state, kept while the page is somewhere else. */
export interface NewWorkDraft {
  readonly text: string;
  readonly sample: string | undefined;
  readonly picked: string | undefined;
  readonly picks: readonly string[] | undefined;
  readonly reads: readonly string[];
  readonly inputs?: InputValues | undefined;
}

const NO_VALUES: Readonly<Record<string, string>> = {};

/** The refusals of the engine that name a repo to read; the screen says what it can do about them. */
const READ_REFUSALS: ReadonlySet<string> = new Set(["read_repo_unknown", "read_repo_unusable", "read_repo_local_only"]);

export function NewWork({ bridge, setup, ref, repoId, onStarted, onOpenRepos, draft, onDraft, onOpenAgent, onOpenConnections }: NewWorkProps) {
  const [expanded, setExpanded] = useState(draft !== undefined);
  const [text, setText] = useState(draft?.text ?? "");
  // Counts the opens that came with a text: each one selects it.
  const [selectAsked, setSelectAsked] = useState(0);
  const [repoAsked, setRepoAsked] = useState(0);
  const repoTrigger = useRef<HTMLButtonElement>(null);
  // The text a screen filled in for the user: while the box still holds it, the label says it is a sample.
  const [sample, setSample] = useState<string | undefined>(draft?.sample);
  const [picked, setPicked] = useState<string | undefined>(draft?.picked);
  // Undefined until the user picks repos: then the open repo list's repo, if any, is the choice.
  const [picks, setPicks] = useState<readonly string[] | undefined>(draft?.picks);
  const repoIds = picks ?? (repoId === undefined ? [] : [repoId]);
  // The repos picked under "Also read": kept while another workflow is chosen, but sent only for one that reads.
  const [reads, setReads] = useState<readonly string[]>(draft?.reads ?? []);
  // The engine refused a repo to read: its message and what it was refused for.
  const [refusal, setRefusal] = useState<{ readonly key: string; readonly message: string } | undefined>(undefined);
  // What was typed into the inputs of the workflow it was typed for: choosing another workflow starts them empty.
  const [typed, setTyped] = useState<InputValues | undefined>(draft?.inputs);
  // The inputs the user has left, and whether Start was tried: a required input that is empty says so in words after either.
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [tried, setTried] = useState(false);
  // The workflow the user asked to add a repo to read for: the Repo row then shows the picker.
  const [addingRepoFor, setAddingRepoFor] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const latest = useRef<NewWorkDraft>({ text, sample, picked, picks, reads, inputs: typed });
  latest.current = { text, sample, picked, picks, reads, inputs: typed };
  const heard = useRef(onDraft);
  heard.current = onDraft;
  useEffect(
    () => () => {
      const held = latest.current;
      const typedAny = Object.values(held.inputs?.values ?? {}).some((value) => value !== "");
      heard.current?.(held.text === "" && held.picked === undefined && held.picks === undefined && held.reads.length === 0 && !typedAny ? undefined : held);
    },
    [],
  );
  const input = useRef<HTMLTextAreaElement>(null);
  // What had focus before the input took it: Escape gives it back.
  const origin = useRef<HTMLElement | undefined>(undefined);
  const reasonId = useId();

  const suggestion = useSuggestion(bridge, text);
  const suggestedId = suggestion?.workflowId;
  // The user's own choice wins; until then the engine's suggestion applies. An out-of-date
  // suggestion is still shown, so the name does not flicker, but Start waits for the current one.
  const shown = setup.workflows.find((candidate) => candidate.id === (picked ?? suggestedId));
  const workflow = picked !== undefined || suggestion?.fresh === true ? shown : undefined;
  // In the setup's order; a repo that left the setup, or that the workflow cannot run on, drops out.
  const repos = reposFor(shown, setup.repos);
  // A workflow that uses no repo starts with none, whatever the open list's repo is.
  const mode = repoMode(shown);
  const chosenRepos = mode === "none" ? [] : repos.filter((repo) => repoIds.includes(repo.id)).map((repo) => repo.id);
  // The repo picker shows for a workflow that works in a repo, and for one that reads a repo once it has one or the user asks for one.
  const showRepos = mode === "picker" || (mode === "optional" && (chosenRepos.length > 0 || addingRepoFor === shown?.id));
  const inputs = shown?.inputs ?? [];
  const values = typed !== undefined && typed.workflowId === shown?.id ? typed.values : NO_VALUES;
  const lacking = missingInputs(shown, values);
  const connections = shown === undefined ? [] : connectionLines(shown, setup.connections);
  const notReady = connections.find((line) => line.problem !== undefined);
  const blocked = noChecks(shown, setup.repos, chosenRepos, setup.workflows);
  // The switch is for a workflow that offers it, on one repo; the choice is kept per repo.
  const offersCommit = shown?.start.commitByItself === true;
  const commit = useCommitChoice(bridge, offersCommit && chosenRepos.length === 1 ? chosenRepos[0] : undefined);
  const bareRepo = offersCommit && chosenRepos.length === 1 ? setup.repos.find((repo) => repo.id === chosenRepos[0] && repo.checks.length === 0) : undefined;
  // A tool that cannot run an agent of the workflow is said before Start, and Start waits: the engine would refuse it too.
  const problems = shown === undefined ? [] : toolProblems(shown);
  const baseReason =
    missing({ workflow, text, repoIds: chosenRepos }) ??
    inputsReason(lacking) ??
    (notReady === undefined ? undefined : TEXT.connectionNotReady) ??
    blocked?.reason ??
    (problems.length > 0 ? toolsMissing(problems.length) : undefined);
  // Under "Also read": the repo the item lives in, the picks that are still in the setup, and what each is sent to.
  const mainId = chosenRepos.length === 1 ? chosenRepos[0] : undefined;
  const reader = readerOf(shown, setup.agents);
  const mayRead = readsAllowed(shown);
  // A pick the Repo row does not show (no repo needed, or an optional repo not chosen) is not in play.
  const readIds = showRepos ? reads.filter((id) => id !== mainId && setup.repos.some((repo) => repo.id === id)) : [];
  const facts = mayRead ? readFacts(setup.repos, mainId, readIds, reader, shown?.name ?? "") : undefined;
  const reason = baseReason ?? facts?.reason;
  // The engine's refusal belongs to the repos it was given for: any change drops it.
  const refusalKey = `${shown?.id}|${mainId}|${readIds.join()}`;
  const engineRefusal = refusal?.key === refusalKey ? refusal.message : undefined;
  const sampleShown = sample !== undefined && text === sample;
  // A question the engine has just read: with nothing picked Ask is the suggestion (the line says why);
  // a picked workflow that changes code stays, with a way to switch; a read-only pick needs no line.
  const ask = setup.workflows.find((candidate) => candidate.id === ASK_ID);
  const readsAsQuestion = ask !== undefined && suggestion?.fresh === true && suggestion.reason === "question";
  const askLine = readsAsQuestion && (picked === undefined || shown?.kind === "task");
  const askSwitch = askLine && picked !== undefined;

  // The user's own choice of workflow; what the old one said about its inputs is forgotten.
  const choose = (id: string) => {
    setPicked(id);
    // Picking the workflow already shown changes nothing: what was typed stays.
    if (id === shown?.id) return;
    setTyped(undefined);
    setTouched(new Set());
    setTried(false);
  };
  const typeInput = (id: string, value: string) => {
    if (shown !== undefined) setTyped({ workflowId: shown.id, values: { ...values, [id]: value } });
  };

  useImperativeHandle(ref, () => ({
    open(prefill) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== input.current) origin.current = active;
      if (prefill?.workflowId !== undefined) choose(prefill.workflowId);
      if (prefill?.repoId !== undefined) setPicks([prefill.repoId]);
      else if (prefill?.noRepo === true) {
        // The answer's repos are not this work's: Repo and Also read start empty, and Repo takes the focus.
        setPicks([]);
        setReads([]);
        setRepoAsked((count) => count + 1);
      }
      if (prefill?.text !== undefined) {
        setText(prefill.text);
        setSample(prefill.sample === false ? undefined : prefill.text);
        setSelectAsked((count) => count + 1);
      }
      setExpanded(true);
      if (prefill?.repoId === undefined && prefill?.noRepo === true) return;
      input.current?.focus();
    },
  }));
  // Selected once the new text is in the box, not before: selecting in `open` would select the old text.
  useEffect(() => {
    if (selectAsked > 0) input.current?.select();
  }, [selectAsked]);
  // The Repo field exists only once the input is expanded, so it takes the focus after that render.
  useEffect(() => {
    if (repoAsked > 0) repoTrigger.current?.focus();
  }, [repoAsked]);

  const collapse = () => {
    setExpanded(false);
    const target = origin.current;
    origin.current = undefined;
    if (target?.isConnected) target.focus();
    else input.current?.blur();
  };

  // `readIdsToSend` is given by "Remove and start", which starts with the repos that can be read; the setup's reasons are then
  // about the repos just removed.
  const start = async (readIdsToSend?: readonly string[]) => {
    // A try with a required input empty makes every empty one say so.
    if (lacking.length > 0) setTried(true);
    if (workflow === undefined || baseReason !== undefined || busy) return;
    if (readIdsToSend === undefined && reason !== undefined) return;
    // "Remove and start" skips the reason of the repos just removed, not one that still holds for the rest.
    if (readIdsToSend !== undefined && mayRead && readFacts(setup.repos, mainId, readIdsToSend, reader, shown?.name ?? "")?.reason !== undefined) return;
    // Reads go with a main repo only: the engine refuses them for an item that has none.
    const readRepoIds = mayRead && chosenRepos.length > 0 ? (readIdsToSend ?? readIds) : [];
    setBusy(true);
    setError(undefined);
    setRefusal(undefined);
    // Only the switch is sent, and only when it is on: the engine decides every other default.
    const sentInputs = inputsToSend(workflow, values);
    const command = { type: "start_item", workflowId: workflow.id, repoIds: chosenRepos, ...(readRepoIds.length > 0 && { readRepoIds: [...readRepoIds] }), text: text.trim(), ...(sentInputs !== undefined && { inputs: sentInputs }), ...(offersCommit && commit.on && { options: { commitByItself: true } }) } as const;
    const reply = await bridge.command(command).catch((cause: unknown) => ({ ok: false as const, error: { code: "bridge_error", message: String(cause) } }));
    setBusy(false);
    if (!reply.ok) {
      if (READ_REFUSALS.has(reply.error.code)) setRefusal({ key: `${workflow.id}|${mainId}|${readRepoIds.join()}`, message: reply.error.message });
      else setError(reply.error.code === BRIDGE_ERROR_CODES.notConnected ? TEXT.notConnected : TEXT.failed(reply.error.message));
      return;
    }
    if (offersCommit) commit.remember();
    setText("");
    setPicked(undefined);
    setPicks(undefined);
    setReads([]);
    setTyped(undefined);
    setTouched(new Set());
    setTried(false);
    collapse();
    onStarted(reply.data.itemId, { workflowId: workflow.id, repoIds: command.repoIds });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    // A dropdown that handled Escape has already prevented it.
    if (event.key === "Escape" && !event.defaultPrevented && expanded) {
      event.preventDefault();
      collapse();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void start();
    }
  };
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void start();
  };

  const toggleRepo = (id: string) => {
    const next = repoIds.includes(id) ? repoIds.filter((chosen) => chosen !== id) : [...repoIds, id];
    setPicks(next);
    // The repo the item lives in cannot also be one it only reads.
    setReads((current) => current.filter((read) => !next.includes(read)));
  };
  const toggleRead = (id: string) => {
    if (readIds.includes(id)) setReads(readIds.filter((read) => read !== id));
    else if (readIds.length < MAX_READS) setReads([...readIds, id]);
  };
  // "Remove and start": the repos that cannot be read are dropped (the ones the engine named, else all picks) and the item starts with the rest.
  const removeAndStart = () => {
    const named = engineRefusal === undefined ? [] : namedIn(engineRefusal, readIds);
    const dropped = facts !== undefined && facts.removable.length > 0 ? facts.removable : named.length > 0 ? named : readIds;
    const keep = readIds.filter((id) => !dropped.includes(id));
    setReads(keep);
    void start(keep);
  };
  const way = facts === undefined ? undefined : wayOut(facts, reader, shown?.name ?? "");
  const alsoReadSummary = !mayRead ? TEXT.alsoReadOff : readIds.length === 0 ? TEXT.alsoReadNone : readIds.length === 1 ? (readIds[0] ?? "") : TEXT.alsoReadCount(readIds.length);
  const keptReads = !mayRead && readIds.length > 0;
  // An investigation that needs no repo starts from what happened.
  const asksWhat = expanded && shown?.kind === "investigation" && !needsRepo(shown);
  const commands = shown ? commandsOf(shown, setup.repos, chosenRepos) : [];
  const runsAsYou = shown !== undefined && runsCommands(shown);

  return (
    <div className="np">
      <form className="np-form" aria-label={TEXT.form} data-expanded={expanded || undefined} onKeyDown={onKeyDown} onSubmit={onSubmit}>
        <div className="np-top">
          <div className="np-field">
            <label htmlFor={`${reasonId}-text`} className={sampleShown ? "np-sample-label" : asksWhat ? "np-what-label" : "visually-hidden"}>
              {sampleShown ? TEXT.sampleLabel : asksWhat ? TEXT.whatHappened : TEXT.describe}
            </label>
            <textarea
              id={`${reasonId}-text`}
              ref={input}
              className="np-text"
              rows={expanded ? 3 : 1}
              maxLength={MAX_TEXT}
              placeholder={TEXT.placeholder}
              value={text}
              onFocus={(event) => {
                if (!expanded && event.relatedTarget instanceof HTMLElement) origin.current = event.relatedTarget;
                setExpanded(true);
              }}
              onChange={(event) => setText(event.target.value)}
            />
          </div>
          {expanded && (
            <Button variant="plain" className="np-collapse" aria-label={TEXT.collapse} onClick={collapse}>
              ⌄
            </Button>
          )}
        </div>
        {expanded && (
          <div className="np-body">
            <div className="np-row">
              <Picker
                label={TEXT.workflow}
                summary={shown ? `${shown.name}${picked === undefined ? ` (${TEXT.suggested})` : ""}` : TEXT.chooseWorkflow}
                searchLabel={TEXT.searchWorkflows}
                multi={false}
                selected={new Set(shown ? [shown.id] : [])}
                groups={KIND_GROUPS.map(({ kind, heading }) => ({
                  heading,
                  options: setup.workflows
                    .filter((candidate) => candidate.kind === kind)
                    .map((candidate) => ({ id: candidate.id, label: candidate.name, tag: [noteOf(candidate), candidate.id === suggestedId ? TEXT.suggested : undefined].filter(Boolean).join(" · ") })),
                }))}
                onPick={choose}
              />
              {inputs.map((field) => (
                <InputField key={field.id} input={field} value={values[field.id] ?? ""} tried={tried || touched.has(field.id)} onChange={(value) => typeInput(field.id, value)} onTouched={() => setTouched((seen) => new Set(seen).add(field.id))} />
              ))}
            </div>
            <div className="np-row">
              {!showRepos && (
                <>
                  <span className="np-muted">{TEXT.repo}</span>
                  <span>{TEXT.noRepoNeeded}</span>
                  {mode === "optional" && (
                    <Button
                      variant="link"
                      inline
                      onClick={() => {
                        setAddingRepoFor(shown?.id);
                        setRepoAsked((count) => count + 1);
                      }}
                    >
                      {TEXT.addRepoToRead}
                    </Button>
                  )}
                </>
              )}
              {showRepos && (
              <Picker
                label={TEXT.repos}
                summary={chosenRepos.length === 0 ? (shown === undefined || needsRepo(shown) ? TEXT.chooseRepos : TEXT.optional) : chosenRepos.length === 1 ? (chosenRepos[0] ?? "") : TEXT.repoCount(chosenRepos.length)}
                searchLabel={TEXT.searchRepos}
                multi
                triggerRef={repoTrigger}
                selected={new Set(chosenRepos)}
                groups={[{ options: repos.map((repo) => ({ id: repo.id, label: repo.id })) }]}
                onPick={toggleRepo}
              />
              )}
              {showRepos && shown !== undefined && (
                <Picker
                  label={TEXT.alsoRead}
                  summary={alsoReadSummary}
                  searchLabel={TEXT.searchAlsoRead}
                  multi
                  disabled={!mayRead}
                  title={TEXT.alsoReadTitle}
                  status={TEXT.picked(readIds.length)}
                  {...(mainId !== undefined && { footer: TEXT.mainNotListed(mainId) })}
                  selected={new Set(readIds)}
                  groups={[
                    {
                      options: readChoices(setup.repos, mainId, readIds, reader).map((choice) => ({
                        id: choice.id,
                        label: choice.id,
                        tag: choice.picked ? TEXT.readOnly : undefined,
                        ...(choice.blocked !== undefined && {
                          blocked: {
                            mark: choice.blocked.mark,
                            note: choice.blocked.note,
                            ...(choice.blocked.settings === true && onOpenRepos !== undefined && { link: { label: TEXT.fixFolder, onClick: onOpenRepos } }),
                          },
                        }),
                      })),
                    },
                  ]}
                  onPick={toggleRead}
                />
              )}
            </div>
            {connections.length > 0 && (
              <div className="np-conns">
                <span className="np-fl">{TEXT.connections}</span>
                <ul className="np-conn-list" aria-label={TEXT.connections}>
                  {connections.map((line) => (
                    <li key={line.id} className="np-conn">
                      <PlugIcon size={12} />
                      <span className="np-conn-name">{line.name}</span>
                      {line.labels.map((label) => (
                        <Pill key={label}>{label}</Pill>
                      ))}
                    </li>
                  ))}
                </ul>
                {connections.map(
                  (line) =>
                    line.problem !== undefined && (
                      <p key={line.id} className="np-conn-problem">
                        <StatusMark status="failed" className="symbol" word="spoken" /> {line.problem}
                        {onOpenConnections !== undefined && (
                          <>
                            {" "}
                            <Button variant="link" inline onClick={onOpenConnections}>
                              {TEXT.openConnections}
                            </Button>
                          </>
                        )}
                      </p>
                    ),
                )}
              </div>
            )}
            {shown && (
              <div className="np-steps">
                <span className="visually-hidden">{TEXT.steps}: </span>
                {stepSegments(shown, setup.agents).map((segment, index) => (
                  <span key={index} className="np-step">
                    <span className="mono">{segment.step}</span> · <span>{segment.agent}</span>
                    {segment.cliId !== undefined && (
                      <>
                        {" · "}
                        <span className="np-tool" data-missing={segment.toolMissing || undefined}>
                          {segment.toolMissing ? (
                            <>
                              <span aria-hidden="true">{markOf("failed").symbol} </span>
                              {toolName(segment.cliId)}
                            </>
                          ) : (
                            <ToolMark cliId={segment.cliId} />
                          )}
                        </span>
                      </>
                    )}
                    {segment.may !== undefined && <> · {segment.may}</>}
                    {segment.shellForcedOn && (
                      <span className="np-step-warn" title={CODEX_SHELL_WARNING}>
                        {" "}
                        {markOf("warning").symbol} shell can't be off
                      </span>
                    )}
                  </span>
                ))}
              </div>
            )}
            {problems.map((problem) => (
              <ToolProblemLine key={problem.text} className="np-tool-problem" text={problem.text} cliId={problem.cliId} state={problem.state} agents={problem.agents} names={problem.names} onOpenAgent={onOpenAgent} />
            ))}
            {commands.length > 0 && (
              <p className="np-commands">
                <span className="np-muted">{TEXT.runs}</span>
                {commands.map((command) => (
                  <Pill key={command} as="code" className="mono">
                    {command}
                  </Pill>
                ))}
              </p>
            )}
            {runsAsYou && <p className="np-runs-as">{TEXT.runsAsYou}</p>}
            {/* A connection this computer lacks is said by the connections line, in the engine's own words. */}
            {shown?.warnings.filter((warning) => !connections.some((line) => line.problem === warning)).map((warning) => (
              <p key={warning} className="np-warning">
                <span className="symbol" aria-hidden="true">
                  !
                </span>
                <span className="visually-hidden">{TEXT.warning}: </span>
                {warning}
              </p>
            ))}
            {shown !== undefined && !mayRead && (
              <p className="np-reads-off">
                {TEXT.readsOff(shown.name, shown.kind === "task")}
                {keptReads && ` ${TEXT.notRead(new Intl.ListFormat("en").format(readIds))}`}
              </p>
            )}
            {facts !== undefined && (
              <div className="np-reads">
                <ul className="np-read-list" aria-label={TEXT.alsoRead}>
                  {facts.lines.map((line) => (
                    <li key={line.id} className="np-read">
                      <code className="np-read-id mono">{line.id}</code>
                      <span className="np-muted">{line.part === "main repo" ? TEXT.mainRepo : TEXT.alsoReadPart}</span>
                      <span className="np-read-sent">
                        {line.problem === undefined ? (
                          line.sent
                        ) : (
                          <>
                            <StatusMark status={line.problem.mark} word="spoken" className="symbol" /> {line.problem.text}
                          </>
                        )}
                      </span>
                      {line.part === "also read" && (
                        <Button variant="plain" className="np-read-remove" aria-label={TEXT.removeRead(line.id)} onClick={() => toggleRead(line.id)}>
                          {markOf("failed").symbol}
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
                <p className="np-read-changes">
                  <span className="np-muted">{TEXT.changes}</span> {facts.changes}
                </p>
                {facts.refusal !== undefined && <p className="np-way">{facts.refusal}</p>}
                {way !== undefined && (
                  <>
                    <p className="np-way">
                      {way.text}
                      {way.settings && onOpenRepos !== undefined && (
                        <>
                          {" "}
                          <Button variant="link" inline onClick={onOpenRepos}>
                            {TEXT.fixInSettings}
                          </Button>
                        </>
                      )}
                    </p>
                    <Button variant="secondary" className="np-remove-start" disabled={busy} onClick={removeAndStart}>
                      {TEXT.removeAndStart(way.remaining)}
                    </Button>
                  </>
                )}
              </div>
            )}
            {engineRefusal !== undefined && way === undefined && (
              <div className="np-reads" role="alert">
                <p className="np-way">
                  <StatusMark status="failed" className="symbol" word="spoken" /> {engineRefusal}
                </p>
                <Button variant="secondary" className="np-remove-start" disabled={busy} onClick={removeAndStart}>
                  {TEXT.removeAndStart(1 + (namedIn(engineRefusal, readIds).length > 0 ? readIds.length - namedIn(engineRefusal, readIds).length : 0))}
                </Button>
              </div>
            )}
            {askLine && ask !== undefined && (
              <p className="np-suggest">
                {TEXT.question(ask.name)}
                {askSwitch && (
                  <>
                    {" "}
                    <Button variant="link" inline onClick={() => choose(ask.id)}>
                      {TEXT.switchTo(ask.name)}
                    </Button>
                  </>
                )}
              </p>
            )}
            {blocked?.instead !== undefined && (
              // Why the workflow can't run is the Start reason below; this offers the way out.
              <p className="np-suggest">
                {TEXT.instead(blocked.instead.name)}{" "}
                <Button variant="link" inline onClick={() => choose(blocked.instead!.id)}>
                  {TEXT.switchTo(blocked.instead.name)}
                </Button>
              </p>
            )}
            {offersCommit && (
              <div className="np-row np-commit">
                <Switch label={TEXT.commitSwitch} on={commit.on} disabled={chosenRepos.length !== 1} onFlip={commit.flip} />
                {bareRepo !== undefined && <span className="np-muted">{TEXT.noChecksNote(bareRepo.id)}</span>}
              </div>
            )}
            <div className="np-row np-foot">
              <span id={reasonId} className="np-reason">
                {reason ?? (sampleShown ? TEXT.sampleHint : undefined)}
              </span>
              {/* A grey Start takes no click itself (see the CSS), so the wrapper hears it: a click there is a try. */}
              <span className="np-start-wrap" onClick={() => reason !== undefined && setTried(true)}>
                <Button variant="primary" type="submit" className="np-start" disabled={reason !== undefined || busy} aria-describedby={reason !== undefined ? reasonId : undefined}>
                  {busy ? TEXT.starting : TEXT.start} <span className="mono np-keys">{isMac() ? "⌘↵" : "Ctrl+↵"}</span>
                </Button>
              </span>
            </div>
            {error !== undefined && (
              <p className="np-error" role="alert">
                <StatusMark status="failed" className="symbol" />
                {error}
              </p>
            )}
          </div>
        )}
      </form>
    </div>
  );
}
