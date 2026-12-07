// The form of one connection: a new one (Save and test) or a saved one. A secret value is typed into
// a password field the page never reads into state: it is read from the field when Save is pressed,
// the field is cleared before the command goes out, and nothing keeps the value after that. Text
// from the engine and the server (reasons, tool names, descriptions) is React text only.
import type { Connection } from "@tokama/core";
import { useEffect, useId, useRef, useState } from "react";
import type { TokamaBridge } from "../../shared/bridge.js";
import { clock, sameDay, stamp } from "../format/time.js";
import { Button } from "../ui/Button.js";
import { PlugIcon } from "../ui/icons.js";
import { Segmented } from "../ui/Segmented.js";
import { StatusMark } from "../ui/status.js";
import { ConnectionTools } from "./ConnectionTools.js";
import { canSave, commandFields, connectionId, type FormFields, labelsOf, listingChange, type ListingChange, reachOf, secretNamesOf, splitReason, stateOf, toolCount } from "./connectionsModel.js";

const TEXT = {
  newHeading: "New connection",
  type: "MCP server",
  name: "Name",
  nameHint: "Name it by system and environment. Workflows and every screen show this name.",
  namePlaceholder: "e.g. Logs · prod",
  reach: "How to reach it",
  command: "Command",
  url: "URL",
  commandHint: "Tokama starts this command for each step that uses the connection and stops it when the step ends.",
  urlHint: "Tokama connects to this address while a step that uses the connection runs.",
  urlPlaceholder: "https://…",
  secrets: "Secrets",
  secretsHint: "Kept in your keychain, never in a file. A step gets tools, never the secret.",
  secretsKind: { stdio: "An environment variable of the command.", http: "A header sent to the URL." },
  saved: "Saved in your keychain",
  locked: "Your keychain could not be asked",
  replace: "Replace",
  keepOld: "Keep the saved one",
  removeSecret: "Remove",
  addSecret: "+ Add a secret",
  secretName: "Name of the secret",
  secretValue: (name: string) => (name === "" ? "Value of the new secret" : `Value of ${name}`),
  secretPlaceholder: "Paste the value. It is shown once, here.",
  account: "This key or account can only read",
  accountHint: "You say so; Tokama cannot check it. It shows as “read-only account”.",
  usedBy: "Used by",
  usedByNone: "No workflow names this connection yet.",
  allTicked: "all ticked tools",
  notSandbox: "This is not a sandbox.",
  notSandboxText:
    "Tokama passes this connection only to the steps that name it, and only the tools you ticked. It cannot prove that a tool only reads: the real wall is a read-only key or account. An agent with a shell still runs with your access and can use your own logins (az, psql) without this connection.",
  save: "Save",
  saveAndTest: "Save and test",
  saving: "Saving…",
  testing: "Testing…",
  cancel: "Cancel",
  testAgain: "Test again",
  test: "Test",
  remove: "Remove connection…",
  sample: "A sample connection: it shows how this screen looks. It cannot be changed or tested.",
  willNotStart: "Steps that use this connection will not start until a test passes.",
  notTested: "Test it to list its tools.",
  newTools: (names: readonly string[]) => (names.length === 1 ? `1 new tool since the last test: ${names[0]}. It is not ticked.` : `${names.length} new tools since the last test: ${names.join(", ")}. They are not ticked.`),
  gone: (name: string, steps: string) => `The ticked tool ${name} is gone. It is no longer ticked.${steps === "" ? "" : ` Steps that use this connection: ${steps}.`}`,
  testedAt: (at: number, now: number) => `tested ${sameDay(at, now) ? `today ${clock(at)}` : stamp(at, now)}`,
} as const;

interface SecretRow {
  /** Identifies the row's password field; a name can change while it is typed. */
  readonly key: number;
  readonly name: string;
  /** The keychain holds a value for this name. */
  readonly saved: boolean;
  readonly locked: boolean;
  /** A new secret or a replacement is being typed; the password field is shown. */
  readonly typing: boolean;
}

const rowsOf = (connection: Connection | undefined): SecretRow[] => {
  if (connection === undefined) return [];
  const list = connection.transport.kind === "stdio" ? connection.transport.secretEnv : connection.transport.secretHeaders;
  return list.map((secret, key) => ({ key, name: secret.name, saved: secret.hasSecret, locked: secret.locked === true, typing: false }));
};

export interface ConnectionFormProps {
  readonly bridge: TokamaBridge;
  /** Absent: a new connection. */
  readonly connection: Connection | undefined;
  /** Ids in use, so a new connection gets a free one. */
  readonly takenIds: readonly string[];
  /** The listing change of the Test run in this session, for the line under the heading of the tools. */
  readonly change: ListingChange | undefined;
  /** Workflow names by ref, and the steps of this connection by name, for "Used by". */
  readonly workflowName: (ref: string) => string;
  readonly now: number;
  /** A command was applied (and maybe tested): the page reads the list again and selects `id`. */
  readonly onDone: (id: string, change?: ListingChange | undefined) => void;
  readonly onProblem: (message: string | undefined) => void;
  readonly problem: string | undefined;
  readonly onCancel: () => void;
  readonly onRemove: () => void;
}

export function ConnectionForm({ bridge, connection, takenIds, change, workflowName, now, onDone, onProblem, problem, onCancel, onRemove }: ConnectionFormProps) {
  const ids = { name: useId(), reach: useId(), reachHint: useId(), nameHint: useId() };
  const sample = connection?.sample === true;
  const [name, setName] = useState(connection?.name ?? "");
  const [kind, setKind] = useState<"stdio" | "http">(connection?.transport.kind ?? "stdio");
  const [reaches, setReaches] = useState({ stdio: connection?.transport.kind === "stdio" ? reachOf(connection) : "", http: connection?.transport.kind === "http" ? reachOf(connection) : "" });
  const [rows, setRows] = useState<SecretRow[]>(() => rowsOf(connection));
  const [account, setAccount] = useState(connection?.account === "read-only");
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set(connection?.ticked ?? []));
  const [busy, setBusy] = useState<"save" | "test" | undefined>(undefined);
  const nextKey = useRef(rows.length);
  const inputs = useRef(new Map<number, HTMLInputElement>());
  // A secret still typed when the form goes away is wiped from its field.
  useEffect(() => {
    const fields = inputs.current;
    return () => fields.forEach((field) => (field.value = ""));
  }, []);

  const reach = reaches[kind];
  const form: FormFields = { name, kind, reach, secretNames: rows.map((row) => row.name.trim()).filter((rowName) => rowName !== ""), account };
  const saved = connection === undefined ? undefined : { name: connection.name, kind: connection.transport.kind, reach: reachOf(connection), names: secretNamesOf(connection) };
  const fieldsDirty =
    saved === undefined ||
    saved.name !== name.trim() ||
    saved.kind !== kind ||
    saved.reach !== reach.trim() ||
    (connection?.account === "read-only") !== account ||
    rows.some((row) => row.typing) ||
    rows.length !== saved.names.length;
  const savedTicks = new Set(connection?.ticked ?? []);
  const ticksDirty = ticked.size !== savedTicks.size || [...ticked].some((tool) => !savedTicks.has(tool));
  const dirty = fieldsDirty || ticksDirty;

  /** The values typed in the password fields, by secret name. Every field is cleared as it is read. */
  const takeSecrets = (): Record<string, string> => {
    const values: Record<string, string> = {};
    for (const row of rows) {
      const field = inputs.current.get(row.key);
      if (field === undefined) continue;
      if (field.value !== "" && row.name.trim() !== "") values[row.name.trim()] = field.value;
      field.value = "";
    }
    return values;
  };

  const run = async (test: boolean) => {
    setBusy(test ? "test" : "save");
    onProblem(undefined);
    const secrets = takeSecrets();
    let current = connection;
    let changed = false;
    try {
      if (fieldsDirty) {
        const fields = { ...commandFields(form, connection), ...(Object.keys(secrets).length > 0 ? { secrets } : {}) };
        const reply =
          connection === undefined
            ? await bridge.command({ type: "add_connection", id: connectionId(form.name, takenIds), ...fields })
            : await bridge.command({ type: "edit_connection", connectionId: connection.id, ...fields });
        if (!reply.ok) return onProblem(reply.error.message);
        current = reply.data.connection;
        changed = true;
      }
      if (current !== undefined && ticksDirty) {
        const want = current.tools.filter((tool) => ticked.has(tool.name)).map((tool) => tool.name);
        if (want.length !== current.ticked.length || want.some((tool) => !current!.ticked.includes(tool))) {
          const reply = await bridge.command({ type: "set_connection_tools", connectionId: current.id, ticked: want });
          if (!reply.ok) {
            if (changed) onDone(current.id);
            return onProblem(reply.error.message);
          }
          current = reply.data.connection;
          changed = true;
        }
      }
      let listing: ListingChange | undefined;
      if (test && current !== undefined) {
        const before = current.tools;
        const reply = await bridge.command({ type: "test_connection", connectionId: current.id });
        if (!reply.ok) {
          if (changed) onDone(current.id);
          return onProblem(reply.error.message);
        }
        listing = listingChange(before, reply.data.connection.tools, reply.data.gone);
        changed = true;
      }
      if (current !== undefined && changed) onDone(current.id, listing);
    } catch (error) {
      onProblem(String(error));
    } finally {
      setBusy(undefined);
    }
  };

  const patchRow = (key: number, patch: Partial<SecretRow>) => setRows((all) => all.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  const dropRow = (key: number) => {
    const field = inputs.current.get(key);
    if (field !== undefined) field.value = "";
    inputs.current.delete(key);
    setRows((all) => all.filter((row) => row.key !== key));
  };
  const addRow = () => setRows((all) => [...all, { key: nextKey.current++, name: "", saved: false, locked: false, typing: true }]);

  const state = connection === undefined ? undefined : stateOf(connection);
  const tested = connection?.tested;
  const failure = tested?.ok === false && tested.reason !== undefined ? splitReason(tested.reason) : undefined;
  const busyNow = busy !== undefined;
  const goneSteps = (connection?.usedBy ?? []).flatMap((use) => (use.steps.length === 0 ? [workflowName(use.workflowId)] : use.steps.map((step) => `${workflowName(use.workflowId)} › ${step}`))).join(", ");

  return (
    <form
      className="cx-detail"
      aria-label={connection?.name ?? TEXT.newHeading}
      onSubmit={(event) => {
        event.preventDefault();
        if (!sample && canSave(form) && !busyNow && dirty) void run(connection === undefined);
      }}
    >
      <header className="cx-head">
        <div className="cx-title">
          <PlugIcon size={16} />
          <h2 className="ellipsis" title={connection?.name}>
            {connection?.name ?? TEXT.newHeading}
          </h2>
          {connection !== undefined && labelsOf(connection).map((label) => <span key={label} className="cx-chip">{label}</span>)}
        </div>
        <p className="cx-muted">{TEXT.type}</p>
        {connection !== undefined && state !== undefined && (
          <p className="cx-state">
            <StatusMark status={state} word="visible" />
            {tested !== undefined && <span className="cx-muted"> {TEXT.testedAt(tested.at, now)}{tested.ok ? ` · ${toolCount(connection.tools.length)}` : ""}</span>}
            {!sample && (
              <Button variant="link" disabled={busyNow || !canSave(form)} onClick={() => void run(true)}>
                {busy === "test" ? TEXT.testing : tested === undefined ? TEXT.test : TEXT.testAgain}
              </Button>
            )}
          </p>
        )}
        {tested === undefined && connection !== undefined && <p className="cx-muted">{TEXT.notTested}</p>}
        {failure !== undefined && (
          <div className="cx-failure">
            <p className="cx-plain">{failure.plain}</p>
            {failure.server !== "" && <pre className="cx-server mono">{failure.server}</pre>}
            <p className="cx-muted">{TEXT.willNotStart}</p>
          </div>
        )}
      </header>
      {sample && <p className="cx-note-line">{TEXT.sample}</p>}

      <div className="cx-field">
        <label htmlFor={ids.name}>{TEXT.name}</label>
        <input id={ids.name} className="cx-input" type="text" value={name} placeholder={TEXT.namePlaceholder} disabled={sample} autoComplete="off" aria-describedby={ids.nameHint} onChange={(event) => setName(event.target.value)} />
        <p id={ids.nameHint} className="cx-hint">
          {TEXT.nameHint}
        </p>
      </div>

      <div className="cx-field">
        <span id={ids.reach}>{TEXT.reach}</span>
        <Segmented
          labelledBy={ids.reach}
          options={[
            { value: "stdio", label: TEXT.command },
            { value: "http", label: TEXT.url },
          ]}
          value={kind}
          onChange={(next) => !sample && setKind(next)}
        />
        <input
          className="cx-input mono"
          type="text"
          aria-label={kind === "stdio" ? TEXT.command : TEXT.url}
          aria-describedby={ids.reachHint}
          value={reach}
          placeholder={kind === "http" ? TEXT.urlPlaceholder : undefined}
          disabled={sample}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setReaches({ ...reaches, [kind]: event.target.value })}
        />
        <p id={ids.reachHint} className="cx-hint">
          {kind === "stdio" ? TEXT.commandHint : TEXT.urlHint}
        </p>
      </div>

      <div className="cx-field" role="group" aria-label={TEXT.secrets}>
        <h3>{TEXT.secrets}</h3>
        <p className="cx-hint">{TEXT.secretsHint}</p>
        {rows.map((row) => (
          <div key={row.key} className="cx-secret">
            {row.saved || row.locked || row.name !== "" || !row.typing ? (
              <span className="mono cx-secret-name">{row.name}</span>
            ) : (
              <input className="cx-input mono cx-secret-name" type="text" aria-label={TEXT.secretName} autoComplete="off" spellCheck={false} onChange={(event) => patchRow(row.key, { name: event.target.value })} />
            )}
            {row.typing ? (
              <input
                className="cx-input cx-secret-value"
                type="password"
                autoComplete="new-password"
                aria-label={TEXT.secretValue(row.name)}
                placeholder={TEXT.secretPlaceholder}
                ref={(field) => {
                  if (field === null) inputs.current.delete(row.key);
                  else inputs.current.set(row.key, field);
                }}
              />
            ) : (
              <span className="cx-secret-state">
                {row.saved ? (
                  <>
                    <StatusMark status="passed" word="hidden" /> {TEXT.saved}
                  </>
                ) : row.locked ? (
                  <>
                    <StatusMark status="warning" word="hidden" /> {TEXT.locked}
                  </>
                ) : null}
              </span>
            )}
            {!sample && (
              <span className="cx-secret-actions">
                {!row.typing && (
                  <Button variant="link" aria-label={`${TEXT.replace} ${row.name}`} onClick={() => patchRow(row.key, { typing: true })}>
                    {TEXT.replace}
                  </Button>
                )}
                {row.typing && row.saved && (
                  <Button
                    variant="link"
                    onClick={() => {
                      const field = inputs.current.get(row.key);
                      if (field !== undefined) field.value = "";
                      patchRow(row.key, { typing: false });
                    }}
                  >
                    {TEXT.keepOld}
                  </Button>
                )}
                <Button variant="link" aria-label={`${TEXT.removeSecret} ${row.name === "" ? "the new secret" : row.name}`} onClick={() => dropRow(row.key)}>
                  {TEXT.removeSecret}
                </Button>
              </span>
            )}
          </div>
        ))}
        {!sample && (
          <>
            <Button variant="link" className="cx-start" onClick={addRow}>
              {TEXT.addSecret}
            </Button>
            <p className="cx-hint">{TEXT.secretsKind[kind]}</p>
          </>
        )}
        <label className="cx-check">
          <input type="checkbox" checked={account} disabled={sample} onChange={(event) => setAccount(event.target.checked)} />
          <span>
            {TEXT.account}
            <small>{TEXT.accountHint}</small>
          </span>
        </label>
      </div>

      {change !== undefined && (
        <div className="cx-changes">
          {change.added.length > 0 && (
            <p className="cx-line">
              <StatusMark status="warning" /> {TEXT.newTools(change.added)}
            </p>
          )}
          {change.gone.map((tool) => (
            <p key={tool} className="cx-line">
              <StatusMark status="warning" /> {TEXT.gone(tool, goneSteps)}
            </p>
          ))}
        </div>
      )}
      {connection !== undefined && (
        <ConnectionTools tools={connection.tools} ticked={ticked} added={change?.added ?? []} disabled={sample} onChange={setTicked} />
      )}

      {connection !== undefined && (
        <div className="cx-field">
          <h3>{TEXT.usedBy}</h3>
          {connection.usedBy.length === 0 ? (
            <p className="cx-muted">{TEXT.usedByNone}</p>
          ) : (
            <ul className="cx-used">
              {connection.usedBy.map((use) =>
                (use.steps.length === 0 ? [undefined] : use.steps).map((step) => (
                  <li key={`${use.workflowId}/${step ?? ""}`}>
                    {workflowName(use.workflowId)}
                    {step !== undefined && ` › ${step}`} <span className="cx-muted">· {TEXT.allTicked}</span>
                  </li>
                )),
              )}
            </ul>
          )}
        </div>
      )}

      <div className="cx-note" role="note">
        <p className="cx-note-title">{TEXT.notSandbox}</p>
        <p>{TEXT.notSandboxText}</p>
      </div>

      {problem !== undefined && (
        <p className="cx-problem" role="alert">
          <StatusMark status="failed" /> {problem}
        </p>
      )}
      {!sample && (
        <div className="cx-actions">
          <Button type="submit" variant="primary" size="lg" disabled={!canSave(form) || busyNow || (connection !== undefined && !dirty)}>
            {busy === "save" || (busy === "test" && connection === undefined) ? TEXT.saving : connection === undefined ? TEXT.saveAndTest : TEXT.save}
          </Button>
          {connection === undefined && (
            <Button variant="secondary" size="lg" onClick={onCancel}>
              {TEXT.cancel}
            </Button>
          )}
          {connection !== undefined && (
            <Button variant="danger" size="lg" className="cx-push" onClick={onRemove}>
              {TEXT.remove}
            </Button>
          )}
        </div>
      )}
    </form>
  );
}
