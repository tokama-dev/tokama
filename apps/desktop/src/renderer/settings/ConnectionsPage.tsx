// Settings > Connections: the systems a workflow step may read (logs, a database, tickets), as MCP
// servers that only Tokama uses. A list on the left, the selected connection (or a new one) on the
// right. Add, Test, the tick boxes, edit and remove go through the engine's connection commands.
// Text from the engine and from servers is React text only, never HTML.
import type { Connection, Setup } from "@tokama/core";
import { useId, useRef, useState } from "react";
import type { ConnectionState, TokamaBridge } from "../../shared/bridge.js";
import { ConnectionFailure } from "../shell/ConnectionStatus.js";
import { Button } from "../ui/Button.js";
import { EmptyState } from "../ui/EmptyState.js";
import { PlugIcon } from "../ui/icons.js";
import { DialogFrame, Modal } from "../ui/Modal.js";
import { StatusMark } from "../ui/status.js";
import { ConnectionForm } from "./ConnectionForm.js";
import { labelsOf, stateOf } from "./connectionsModel.js";
import { useConnections } from "./useConnections.js";

const TEXT = {
  heading: "Connections",
  hint: "Your real systems, as MCP servers that only Tokama uses. A workflow says which step may use which.",
  filter: "Filter connections",
  filterFor: (count: number) => `Filter ${count} connections…`,
  add: "+ Add connection",
  list: "Connection list",
  type: "MCP server",
  noMatch: "No connection matches.",
  foot: "This computer only · the list is in Tokama’s own folder, the secrets in your keychain.",
  emptyTitle: "No connections yet",
  emptyText: "A connection lets a workflow step read your logs, a database or tickets. Only Tokama uses it; your Claude Code and Codex CLI setup stay as they are.",
  addEmpty: "Add a connection",
  noKeychain: "Tokama cannot save a secret on this computer right now.",
  noKeychainEnd: "Tokama never keeps a secret in a file.",
  starting: "Starting the engine",
  reconnecting: "Reconnecting to the engine",
  loading: "Loading",
  loadFailed: (message: string) => `Could not load the connections: ${message}`,
} as const;

export interface ConnectionsPageProps {
  readonly bridge: TokamaBridge;
  readonly connection: ConnectionState;
  readonly setup: Setup | undefined;
  /** A fixed time for tests; otherwise the clock. */
  readonly now?: number;
}

export function ConnectionsPage({ bridge, connection, setup, now: fixedNow }: ConnectionsPageProps) {
  const { state, reload } = useConnections(bridge, connection, setup);
  // "new": the form for a new connection is open; an id: that connection; undefined: the first one.
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [problem, setProblem] = useState<string | undefined>(undefined);
  // What the engine said about the last save of each connection (a warning about a stored value), in this session only: the engine does not keep it.
  const [warnings, setWarnings] = useState<Readonly<Record<string, readonly string[] | undefined>>>({});
  const [removing, setRemoving] = useState(false);
  // The record a command of this page just returned. It stands in for the list entry until the next load of the list
  // (`base` is the list it was made against), so the list, the form and the tick count agree at once.
  const [patch, setPatch] = useState<{ readonly base: unknown; readonly connection: Connection } | undefined>(undefined);
  // Counts the saves of this page: only one of them starts a form again from its record. A setup change from elsewhere does not.
  const [revisions, setRevisions] = useState<Readonly<Record<string, number>>>({});
  const addButton = useRef<HTMLButtonElement>(null);
  // The list a callback of an older render must name when it sets `patch`.
  const loaded = useRef<unknown>(undefined);
  loaded.current = state.status === "loaded" ? state.data : undefined;
  const take = (connection: Connection) => {
    setPatch({ base: loaded.current, connection });
    reload();
  };

  if (connection.status === "failed") {
    return (
      <section className="cx-page" aria-label={TEXT.heading}>
        <div className="cx-state-pane">
          <ConnectionFailure state={connection} onRetry={() => void bridge.retryConnection()} />
        </div>
      </section>
    );
  }
  if (connection.status !== "connected" || state.status === "loading") {
    const words = connection.status === "starting" ? TEXT.starting : connection.status === "reconnecting" ? TEXT.reconnecting : TEXT.loading;
    return (
      <section className="cx-page" aria-label={TEXT.heading}>
        <p className="placeholder cx-state-pane">{words}</p>
      </section>
    );
  }
  if (state.status === "failed") {
    return (
      <section className="cx-page" aria-label={TEXT.heading}>
        <p className="placeholder cx-state-pane">{TEXT.loadFailed(state.message)}</p>
      </section>
    );
  }

  const { secretStore } = state.data;
  const patched = patch !== undefined && patch.base === state.data ? patch.connection : undefined;
  const connections = patched === undefined ? state.data.connections : state.data.connections.some((entry) => entry.id === patched.id) ? state.data.connections.map((entry) => (entry.id === patched.id ? patched : entry)) : [...state.data.connections, patched];
  const workflows = new Map((setup?.workflows ?? []).map((workflow) => [workflow.id as string, workflow.name]));
  const workflowName = (ref: string) => workflows.get(ref) ?? ref;
  const current = selected === "new" ? undefined : (connections.find((entry) => entry.id === selected) ?? connections[0]);
  const adding = selected === "new";
  const shown = connections.filter((entry) => entry.name.toLowerCase().includes(query.trim().toLowerCase()));
  const now = fixedNow ?? Date.now();

  const select = (id: string) => {
    setProblem(undefined);
    setSelected(id);
  };
  const removeCurrent = async (entry: Connection): Promise<string | undefined> => {
    const reply = await bridge.command({ type: "remove_connection", connectionId: entry.id });
    if (!reply.ok) return reply.error.message;
    const at = connections.indexOf(entry);
    setSelected((connections[at + 1] ?? connections[at - 1])?.id);
    reload();
    return undefined;
  };

  return (
    <section className="cx-page" aria-label={TEXT.heading}>
      <div className="cx-list-pane">
        <h2 className="settings-heading">{TEXT.heading}</h2>
        <p className="cx-list-hint">{TEXT.hint}</p>
        <input type="text" className="cx-filter" aria-label={TEXT.filter} placeholder={TEXT.filterFor(connections.length)} value={query} onChange={(event) => setQuery(event.target.value)} />
        <Button variant="plain" ref={addButton} className="cx-add" onClick={() => select("new")}>
          {TEXT.add}
        </Button>
        <ul className="cx-list" aria-label={TEXT.list}>
          {shown.map((entry) => (
            <li key={entry.id}>
              <Button variant="plain" className="cx-row" aria-pressed={!adding && entry.id === current?.id} onClick={() => select(entry.id)}>
                <span className="cx-row-top">
                  <span className="ellipsis" title={entry.name}>
                    {entry.name}
                  </span>
                  <span className="cx-row-state">
                    <StatusMark status={stateOf(entry)} word="visible" />
                  </span>
                </span>
                <span className="cx-row-meta ellipsis">{[TEXT.type, ...labelsOf(entry)].join(" · ")}</span>
              </Button>
            </li>
          ))}
          {shown.length === 0 && connections.length > 0 && <li className="cx-muted cx-no-match">{TEXT.noMatch}</li>}
        </ul>
        <p className="cx-foot">{TEXT.foot}</p>
      </div>
      <div className="cx-pane">
        {secretStore !== undefined && (
          <div className="cx-note cx-keychain" role="alert">
            <p className="cx-note-title">
              <StatusMark status="failed" /> {TEXT.noKeychain}
            </p>
            <p>{secretStore.message}</p>
            <p>{TEXT.noKeychainEnd}</p>
          </div>
        )}
        {current === undefined && !adding ? (
          <EmptyState
            className="cx-empty"
            icon={<PlugIcon size={22} />}
            title={TEXT.emptyTitle}
            text={TEXT.emptyText}
            action={
              <Button variant="primary" size="lg" onClick={() => select("new")}>
                {TEXT.addEmpty}
              </Button>
            }
          />
        ) : (
          <ConnectionForm
            key={adding ? "new" : `${current?.id}:${revisions[current?.id ?? ""] ?? 0}`}
            bridge={bridge}
            connection={adding ? undefined : current}
            takenIds={connections.map((entry) => entry.id)}
            warnings={adding || current === undefined ? undefined : warnings[current.id]}
            workflowName={workflowName}
            now={now}
            problem={problem}
            onProblem={setProblem}
            onCancel={() => {
              setProblem(undefined);
              setSelected(undefined);
            }}
            onRemove={() => setRemoving(true)}
            onTicked={take}
            onDone={(saved, saveWarnings) => {
              setWarnings((all) => ({ ...all, [saved.id]: saveWarnings }));
              // A save that ends after the user went to another connection must not pull them back.
              setSelected((now) => (now === undefined || now === "new" || now === saved.id ? saved.id : now));
              setRevisions((all) => ({ ...all, [saved.id]: (all[saved.id] ?? 0) + 1 }));
              take(saved);
            }}
          />
        )}
      </div>
      {removing && current !== undefined && (
        <RemoveConnectionDialog
          connection={current}
          steps={current.usedBy.flatMap((use) => (use.steps.length === 0 ? [workflowName(use.workflowId)] : use.steps.map((step) => `${workflowName(use.workflowId)} › ${step}`)))}
          onRemove={() => removeCurrent(current)}
          onClose={() => setRemoving(false)}
        />
      )}
    </section>
  );
}

interface RemoveConnectionDialogProps {
  readonly connection: Connection;
  /** "<workflow> › <step>" for each step that names the connection. */
  readonly steps: readonly string[];
  /** Removes the connection; resolves to the engine's message when it refused. */
  readonly onRemove: () => Promise<string | undefined>;
  readonly onClose: () => void;
}

function RemoveConnectionDialog({ connection, steps, onRemove, onClose }: RemoveConnectionDialogProps) {
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const remove = async () => {
    setBusy(true);
    setError(undefined);
    const refused = await onRemove().catch((cause: unknown) => String(cause));
    setBusy(false);
    if (refused === undefined) onClose();
    else setError(`Could not remove it: ${refused}`);
  };
  return (
    <Modal labelledBy={titleId} onClose={onClose}>
      <DialogFrame
        titleId={titleId}
        title={`Remove ${connection.name}?`}
        onClose={onClose}
        footer={
          <>
            <Button variant="secondary" autoFocus data-autofocus="" onClick={onClose}>
              Keep
            </Button>
            <Button variant="danger" disabled={busy} onClick={() => void remove()}>
              {busy ? "Removing…" : "Remove connection"}
            </Button>
          </>
        }
      >
        <p>Tokama deletes this connection’s secrets from your keychain and stops listing it.</p>
        {steps.length > 0 ? <p>These steps name it and will not start without it: {steps.join(", ")}.</p> : <p>No workflow step names it.</p>}
        {error !== undefined && (
          <p className="cx-problem" role="alert">
            <StatusMark status="failed" /> {error}
          </p>
        )}
      </DialogFrame>
    </Modal>
  );
}
