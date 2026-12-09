// The form of one connection: a new one (Save and test) or a saved one. A secret value is typed into
// a password field the page never reads into state: it is read from the field when Save is pressed,
// the field is cleared before the command goes out, and nothing keeps the value after that. Text
// from the engine and the server (reasons, tool names, descriptions) is React text only.
// The fields are a draft: they change the record only when Save (or Save and test) is pressed. The
// tick boxes are not part of the draft: each click is saved at once, so the record is the one source
// of the count and of the list.
import type { Connection } from "@tokama/core";
import { useId, useRef, useState } from "react";
import type { TokamaBridge } from "../../shared/bridge.js";
import { clock, sameDay, stamp } from "../format/time.js";
import { Button } from "../ui/Button.js";
import { PlugIcon } from "../ui/icons.js";
import { Pill } from "../ui/Pill.js";
import { Segmented } from "../ui/Segmented.js";
import { StatusMark } from "../ui/status.js";
import { ConnectionTools } from "./ConnectionTools.js";
import { canSave, commandFields, connectionId, type FormFields, labelsOf, reachOf, secretNamesOf, secretNamesProblem, serverKey, stateOf, testTook, toolCount } from "./connectionsModel.js";

type Kind = "stdio" | "http";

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
  otherKindSecrets: (kind: Kind) => `The secrets saved for the ${kind === "stdio" ? "command" : "URL"} are deleted from your keychain when you save.`,
  nameTheSecret: "Name the secret you typed a value for.",
  giveValue: (name: string) => `Give a value for the secret “${name}”.`,
  serverChanges: "Changing the command, URL or secrets clears the tool list and ticks: another server has its own tools. Test again to list them.",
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
  serverSaid: "The server said:",
  took: (took: string) => `took ${took}`,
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
  /** Added in this form, so its name can still be typed. A row from the record keeps its name. */
  readonly fresh: boolean;
}

const rowsOf = (connection: Connection | undefined): SecretRow[] => {
  if (connection === undefined) return [];
  const list = connection.transport.kind === "stdio" ? connection.transport.secretEnv : connection.transport.secretHeaders;
  return list.map((secret, key) => ({ key, name: secret.name, saved: secret.hasSecret, locked: secret.locked === true, typing: false, fresh: false }));
};

export interface ConnectionFormProps {
  readonly bridge: TokamaBridge;
  /** Absent: a new connection. */
  readonly connection: Connection | undefined;
  /** Ids in use, so a new connection gets a free one. */
  readonly takenIds: readonly string[];
  /** What the engine said about the last save (a password in a URL kept as plain text), for the lines under the heading of the tools. This session only. */
  readonly warnings: readonly string[] | undefined;
  /** Workflow names by ref, and the steps of this connection by name, for "Used by". */
  readonly workflowName: (ref: string) => string;
  readonly now: number;
  /** Save (and maybe Test) ended: the page takes the record, reads the list again, selects it and starts this form from the record. */
  readonly onDone: (connection: Connection, warnings?: readonly string[] | undefined) => void;
  /** The ticks were saved: the page takes the record and reads the list again; the form keeps its draft. */
  readonly onTicked: (connection: Connection) => void;
  readonly onProblem: (message: string | undefined) => void;
  readonly problem: string | undefined;
  readonly onCancel: () => void;
  readonly onRemove: () => void;
}

export function ConnectionForm({ bridge, connection, takenIds, warnings: saveWarnings, workflowName, now, onDone, onTicked, onProblem, problem, onCancel, onRemove }: ConnectionFormProps) {
  const ids = { name: useId(), reach: useId(), reachHint: useId(), nameHint: useId() };
  const sample = connection?.sample === true;
  const savedKind = connection?.transport.kind;
  const [name, setName] = useState(connection?.name ?? "");
  const [kind, setKind] = useState<Kind>(savedKind ?? "stdio");
  const [reaches, setReaches] = useState({ stdio: savedKind === "stdio" ? reachOf(connection!) : "", http: savedKind === "http" ? reachOf(connection!) : "" });
  // Secret names are valid for one kind only (a header name has no "_"), so each kind keeps its own rows.
  const [rowsByKind, setRowsByKind] = useState<Record<Kind, SecretRow[]>>(() => ({ stdio: savedKind === "stdio" ? rowsOf(connection) : [], http: savedKind === "http" ? rowsOf(connection) : [] }));
  const [account, setAccount] = useState(connection?.account === "read-only");
  const [busy, setBusy] = useState<"save" | "test" | "tick" | undefined>(undefined);
  // The state above lags a click by a render; this answers at once, so a second click cannot start a second command.
  const working = useRef(false);
  const nextKey = useRef(rowsOf(connection).length);
  const inputs = useRef(new Map<number, HTMLInputElement>());

  const rows = rowsByKind[kind];
  const setRows = (change: (rows: SecretRow[]) => SecretRow[]) => setRowsByKind((all) => ({ ...all, [kind]: change(all[kind]) }));
  const reach = reaches[kind];
  const form: FormFields = { name, kind, reach, secretNames: rows.map((row) => row.name.trim()).filter((rowName) => rowName !== ""), account };
  const savedNames = connection === undefined ? [] : secretNamesOf(connection);
  const serverChanged = connection !== undefined && savedKind !== undefined && serverKey(savedKind, reachOf(connection), savedNames) !== serverKey(kind, reach, form.secretNames);
  const fieldsDirty =
    connection === undefined ||
    connection.name !== name.trim() ||
    savedKind !== kind ||
    serverChanged ||
    (connection.account === "read-only") !== account ||
    rows.some((row) => row.typing) ||
    form.secretNames.join("\n") !== savedNames.join("\n");
  // The secrets of the other kind stay in the keychain until a save of this kind deletes them.
  const otherKindSaved = connection !== undefined && savedKind !== undefined && savedKind !== kind && rowsByKind[savedKind].some((row) => row.saved);

  /** The text in a password field, without clearing it. */
  const typed = (row: SecretRow): string => inputs.current.get(row.key)?.value ?? "";
  /** What the engine would refuse in the secrets, found before anything is read or sent: a refusal must not cost the typed values. */
  const secretsProblem = (): string | undefined => {
    for (const row of rows) if (row.name.trim() === "" && typed(row) !== "") return TEXT.nameTheSecret;
    const problem = secretNamesProblem(kind, form.secretNames);
    if (problem !== undefined) return problem;
    for (const row of rows) if (row.fresh && row.name.trim() !== "" && typed(row) === "") return TEXT.giveValue(row.name.trim());
    return undefined;
  };

  /** The values typed in the password fields, by secret name. Every field is cleared as it is read. */
  const takeSecrets = (): Record<string, string> => {
    const values: Record<string, string> = {};
    for (const row of rows) {
      const value = typed(row);
      if (value !== "" && row.name.trim() !== "") values[row.name.trim()] = value;
    }
    for (const field of inputs.current.values()) field.value = "";
    return values;
  };

  /** Runs one step of a command chain: nothing else starts until it ends. */
  const guarded = async (step: () => Promise<void>) => {
    if (working.current || sample) return;
    working.current = true;
    try {
      await step();
    } catch (error) {
      onProblem(String(error));
    } finally {
      working.current = false;
      setBusy(undefined);
    }
  };

  /** Save, and when `test` is set (or the connection is new) Test. A saved connection that has no edits is only tested. */
  const run = (test: boolean) =>
    guarded(async () => {
      const refused = secretsProblem();
      if (refused !== undefined) return onProblem(refused);
      onProblem(undefined);
      let current = connection;
      let saved = false;
      let warnings: readonly string[] | undefined;
      try {
        if (fieldsDirty) {
          setBusy("save");
          const secrets = takeSecrets();
          const fields = { ...commandFields(form, connection), ...(Object.keys(secrets).length > 0 ? { secrets } : {}) };
          const reply =
            connection === undefined
              ? await bridge.command({ type: "add_connection", id: connectionId(form.name, takenIds), ...fields })
              : await bridge.command({ type: "edit_connection", connectionId: connection.id, ...fields });
          if (!reply.ok) return onProblem(reply.error.message);
          current = reply.data.connection;
          warnings = reply.data.warnings;
          saved = true;
        }
        if (test && current !== undefined) {
          setBusy("test");
          const reply = await bridge.command({ type: "test_connection", connectionId: current.id });
          if (!reply.ok) {
            if (saved) onDone(current, warnings);
            return onProblem(reply.error.message);
          }
          current = reply.data.connection;
          saved = true;
        }
        if (current !== undefined && saved) onDone(current, warnings);
      } catch (error) {
        // The record changed before the failure: the page must show it.
        if (current !== undefined && saved) onDone(current, warnings);
        throw error;
      }
    });

  /** One click on a tick box: the new set of ticked tools is saved at once. */
  const tick = (next: ReadonlySet<string>) =>
    guarded(async () => {
      if (connection === undefined) return;
      onProblem(undefined);
      setBusy("tick");
      const ticked = connection.tools.filter((tool) => next.has(tool.name)).map((tool) => tool.name);
      const reply = await bridge.command({ type: "set_connection_tools", connectionId: connection.id, ticked });
      if (!reply.ok) return onProblem(reply.error.message);
      onTicked(reply.data.connection);
    });

  const patchRow = (key: number, patch: Partial<SecretRow>) => setRows((all) => all.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  const dropRow = (key: number) => {
    const field = inputs.current.get(key);
    if (field !== undefined) field.value = "";
    inputs.current.delete(key);
    setRows((all) => all.filter((row) => row.key !== key));
  };
  const addRow = () => setRows((all) => [...all, { key: nextKey.current++, name: "", saved: false, locked: false, typing: true, fresh: true }]);

  const state = connection === undefined ? undefined : stateOf(connection);
  const tested = connection?.tested;
  // What the engine kept of the last Test that listed the tools: it stays after a restart.
  const newTools = connection?.newTools ?? [];
  const goneTools = connection?.goneTools ?? [];
  const took = connection === undefined ? undefined : testTook(connection);
  const busyNow = busy !== undefined;
  const goneSteps = (connection?.usedBy ?? []).flatMap((use) => (use.steps.length === 0 ? [workflowName(use.workflowId)] : use.steps.map((step) => `${workflowName(use.workflowId)} › ${step}`))).join(", ");

  return (
    <form
      className="cx-detail"
      aria-label={connection?.name ?? TEXT.newHeading}
      onSubmit={(event) => {
        event.preventDefault();
        if (!sample && canSave(form) && !busyNow && fieldsDirty) void run(connection === undefined);
      }}
    >
      <header className="cx-head">
        <div className="cx-title">
          <PlugIcon size={16} />
          <h2 className="ellipsis" title={connection?.name}>
            {connection?.name ?? TEXT.newHeading}
          </h2>
          {connection !== undefined &&
            labelsOf(connection).map((label) => (
              <Pill key={label} round>
                {label}
              </Pill>
            ))}
        </div>
        <p className="cx-muted">{TEXT.type}</p>
        {connection !== undefined && state !== undefined && (
          <p className="cx-state">
            <StatusMark status={state} word="visible" />
            {tested !== undefined && (
              <span className="cx-muted">
                {" "}
                {TEXT.testedAt(tested.at, now)}
                {took === undefined ? "" : ` · ${TEXT.took(took)}`}
                {tested.ok ? ` · ${toolCount(connection.tools.length)}` : ""}
              </span>
            )}
            {!sample && (
              <Button variant="link" disabled={busyNow || !canSave(form)} onClick={() => void run(true)}>
                {busy === "save" ? TEXT.saving : busy === "test" ? TEXT.testing : fieldsDirty ? TEXT.saveAndTest : tested === undefined ? TEXT.test : TEXT.testAgain}
              </Button>
            )}
          </p>
        )}
        {tested === undefined && connection !== undefined && <p className="cx-muted">{TEXT.notTested}</p>}
        {tested?.ok === false && tested.reason !== undefined && (
          <div className="cx-failure">
            <p className="cx-plain">{tested.reason}</p>
            {tested.output !== undefined && (
              <>
                <p className="cx-muted">{TEXT.serverSaid}</p>
                <pre className="cx-output mono" aria-label={TEXT.serverSaid}>
                  {tested.output}
                </pre>
              </>
            )}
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
            {row.fresh ? (
              <input className="cx-input mono cx-secret-name" type="text" aria-label={TEXT.secretName} autoComplete="off" spellCheck={false} value={row.name} onChange={(event) => patchRow(row.key, { name: event.target.value })} />
            ) : (
              <span className="mono cx-secret-name">{row.name}</span>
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
        {otherKindSaved && savedKind !== undefined && (
          <p className="cx-line">
            <StatusMark status="warning" /> {TEXT.otherKindSecrets(savedKind)}
          </p>
        )}
        <label className="cx-check">
          <input type="checkbox" checked={account} disabled={sample} onChange={(event) => setAccount(event.target.checked)} />
          <span>
            {TEXT.account}
            <small>{TEXT.accountHint}</small>
          </span>
        </label>
      </div>

      {(newTools.length > 0 || goneTools.length > 0 || (saveWarnings ?? []).length > 0) && (
        <div className="cx-changes">
          {newTools.length > 0 && (
            <p className="cx-line">
              <StatusMark status="warning" /> {TEXT.newTools(newTools)}
            </p>
          )}
          {goneTools.map((tool) => (
            <p key={tool} className="cx-line">
              <StatusMark status="warning" /> {TEXT.gone(tool, goneSteps)}
            </p>
          ))}
          {(saveWarnings ?? []).map((warning) => (
            <p key={warning} className="cx-line">
              <StatusMark status="warning" /> {warning}
            </p>
          ))}
        </div>
      )}
      {connection !== undefined && (
        <ConnectionTools tools={connection.tools} ticked={new Set(connection.ticked)} added={newTools} disabled={sample || busyNow} onChange={(next) => void tick(next)} />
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
      {connection !== undefined && serverChanged && connection.tools.length > 0 && (
        <p className="cx-line">
          <StatusMark status="warning" /> {TEXT.serverChanges}
        </p>
      )}
      {!sample && (
        <div className="cx-actions">
          <Button type="submit" variant="primary" size="lg" disabled={!canSave(form) || busyNow || (connection !== undefined && !fieldsDirty)}>
            {busy === "save" ? TEXT.saving : busy === "test" && connection === undefined ? TEXT.testing : connection === undefined ? TEXT.saveAndTest : TEXT.save}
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
