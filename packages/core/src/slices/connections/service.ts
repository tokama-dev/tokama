// The use cases on connections: add, edit, remove, Test, tick tools, and read. Secret values go
// from a command into the OS secret store and nowhere else: not into the file, a message, a
// reply or a log. Each change to the file runs once at a time; the engine takes care of that.
import { isMap } from "yaml";
import { systemClock, type Clock } from "../../kernel/clock/index.js";
import type { Connector, ConnectorTarget } from "../../kernel/ports/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import { Secret, scrubSecrets, type SecretRef, type SecretStore } from "../../kernel/secrets/index.js";
import { CONNECTION_TYPE, ConnectionIdSchema, MAX_TEST_OUTPUT, MAX_TEST_REASON, type Connection, type ConnectionTool, type ConnectionSummary } from "../../kernel/schemas/index.js";
import { cutText, scrubTokens } from "../../kernel/text/index.js";
import {
  CONNECTIONS_FILE,
  type ConnectionEntry,
  credentialInValueWarning,
  MAX_CONNECTIONS,
  secretKeys,
  secretLookingProblem,
  tokamaSetsHeader,
  urlProblem,
  type SecretKind,
} from "./format.js";
import { connectionList, editableDocument, formatProblem, readConnectionsFile, syncMap, writeConnections, type ConnectionsFile } from "./file.js";
import { applyListing, checkTicks } from "./ticks.js";

export interface ConnectionsOptions {
  /** Tokama's home folder (`~/.tokama`), which holds `connections.yaml`. */
  readonly tokamaHome: string;
  readonly secrets: SecretStore;
  readonly clock?: Clock;
}

/** `invalid_state`: the OS secret store cannot be used now, so nothing was changed. */
export interface ConnectionsError {
  readonly code: "invalid_request" | "already_exists" | "not_found" | "invalid_config" | "write_failed" | "invalid_state";
  readonly message: string;
}

/** A connection as a client reads it, except the workflows that use it: the caller adds `usedBy`. */
export type ConnectionView = Omit<Connection, "usedBy">;

/** What a client sends to add or edit a connection. Secret values are in `secrets`, by name. */
export interface ConnectionInput {
  readonly name: string;
  readonly server:
    | { readonly transport: "stdio"; readonly command: string; readonly args: readonly string[]; readonly env?: Readonly<Record<string, string>> | undefined }
    | { readonly transport: "http"; readonly url: string };
  readonly secretNames: readonly string[];
  readonly secrets?: Readonly<Record<string, string>> | undefined;
  readonly account?: "read-only" | undefined;
  readonly localAiOnly?: boolean | undefined;
}

const refused = (code: ConnectionsError["code"], message: string): Result<never, ConnectionsError> => err({ code, message });
const invalid = (message: string) => refused("invalid_request", message);

// Control characters and line or paragraph separators, which a name must not hold.
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/gu;

/** The Secret Store key under which a secret of a connection is kept. */
const refOf = (connectionId: string, key: string): SecretRef => ({ connectionId, key });

const kindOf = (entry: Pick<ConnectionEntry, "transport">): SecretKind => (entry.transport === "stdio" ? "env" : "header");
export const secretNamesOf = (entry: ConnectionEntry): readonly string[] => (entry.transport === "stdio" ? (entry.secret_env ?? []) : (entry.secret_headers ?? []));

/** The key of each secret of a stored entry. Its names passed the file's rules, so the keys exist. */
function keysOf(entry: ConnectionEntry): ReadonlyMap<string, string> {
  const keys = secretKeys(kindOf(entry), secretNamesOf(entry));
  return keys.ok ? keys.value : new Map();
}

async function readFile(options: ConnectionsOptions): Promise<Result<ConnectionsFile, ConnectionsError>> {
  const file = await readConnectionsFile(options.tokamaHome);
  return file.ok ? ok(file.value) : refused("invalid_config", `${CONNECTIONS_FILE} has problems; fix them first. ${file.error.map(formatProblem).join("; ")}`);
}

/** The entries of `connections.yaml`; the problems of a file that does not load come back as they are. */
export const loadConnections = readConnectionsFile;

/** What `setup` carries of each stored connection. */
export function summariesOf(entries: readonly ConnectionEntry[]): ConnectionSummary[] {
  return entries.map((entry) => ({
    id: entry.id,
    name: entry.name,
    type: CONNECTION_TYPE,
    ...(entry.account === undefined ? {} : { account: entry.account }),
    ...(entry.local_ai_only === true ? { localAiOnly: true as const } : {}),
    ...((entry.ticked ?? []).length > 0 ? { ticked: [...(entry.ticked ?? [])] } : {}),
  }));
}

/** One secret's state. A store that cannot be asked (a locked keyring) is `locked`, never "missing". */
async function secretState(options: ConnectionsOptions, id: string, name: string, key: string) {
  const has = await options.secrets.has(refOf(id, key));
  if (has.ok) return { name, hasSecret: has.value };
  return has.error.code === "not_found" ? { name, hasSecret: false } : { name, hasSecret: false, locked: true as const };
}

/** The connection as a client reads it: the stored fields and, per secret, whether the secret store has it. */
export async function viewOf(options: ConnectionsOptions, entry: ConnectionEntry): Promise<ConnectionView> {
  const keys = keysOf(entry);
  const states = await Promise.all(secretNamesOf(entry).map((name) => secretState(options, entry.id, name, keys.get(name) ?? "")));
  // A new tool stops being new once the person ticks it.
  const newTools = (entry.new_tools ?? []).filter((name) => !(entry.ticked ?? []).includes(name));
  const common: Omit<ConnectionView, "transport"> = {
    id: entry.id,
    name: entry.name,
    type: CONNECTION_TYPE,
    ...(entry.account === undefined ? {} : { account: entry.account }),
    ...(entry.local_ai_only === true ? { localAiOnly: true as const } : {}),
    tools: (entry.tools ?? []).map((tool): ConnectionTool => ({ name: tool.name, description: tool.description ?? "", ...(tool.read_hint === true ? { readHint: true as const } : {}) })),
    ticked: [...(entry.ticked ?? [])],
    ...(entry.tested === undefined
      ? {}
      : {
          tested: {
            at: entry.tested.at,
            ok: entry.tested.ok,
            ...(entry.tested.took_ms === undefined ? {} : { tookMs: entry.tested.took_ms }),
            ...(entry.tested.reason === undefined ? {} : { reason: entry.tested.reason }),
            ...(entry.tested.output === undefined ? {} : { output: entry.tested.output }),
          },
        }),
    ...(newTools.length > 0 ? { newTools } : {}),
    ...((entry.gone_tools ?? []).length > 0 ? { goneTools: [...(entry.gone_tools ?? [])] } : {}),
  };
  return entry.transport === "stdio"
    ? { ...common, transport: { kind: "stdio", command: entry.command, args: [...(entry.args ?? [])], env: { ...entry.env }, secretEnv: states } }
    : { ...common, transport: { kind: "http", url: entry.url, secretHeaders: states } };
}

/** Why the OS secret store cannot be used now, or undefined. */
export async function secretStoreProblem(options: ConnectionsOptions): Promise<string | undefined> {
  const checked = await options.secrets.check();
  return checked.ok ? undefined : checked.error.message;
}

// ---- input rules ----

interface Checked {
  /** The fields of the entry, as the file holds them (no id, no listing). */
  readonly fields: Record<string, unknown>;
  readonly kind: SecretKind;
  /** Secret name to key. */
  readonly keys: ReadonlyMap<string, string>;
  /** Secret name to the value to store now. */
  readonly values: ReadonlyMap<string, Secret>;
  /** Things worth the person's attention that do not stop the save. */
  readonly warnings: readonly string[];
}

/** A connection that was saved, and what the person should still know about it. */
export interface SavedConnection {
  readonly connection: ConnectionView;
  readonly warnings: readonly string[];
}

function check(input: ConnectionInput): Result<Checked, ConnectionsError> {
  const name = input.name.replace(CONTROL, " ").trim();
  if (name === "" || name.length > 100) return invalid("Give the connection a name of 1 to 100 characters.");
  const kind: SecretKind = input.server.transport === "stdio" ? "env" : "header";
  const keys = secretKeys(kind, input.secretNames);
  if (!keys.ok) return invalid(keys.error);
  const values = new Map<string, Secret>();
  for (const [secretName, value] of Object.entries(input.secrets ?? {})) {
    if (!keys.value.has(secretName)) return invalid(`A value is given for '${cutText(secretName.replace(CONTROL, "?"), 60)}', which is not in the list of secrets.`);
    if (kind === "header" && !/^[\x20-\x7e]+$/.test(value)) return invalid(`The value of the header '${secretName}' must be plain ASCII text on one line.`);
    if (value.includes("\0")) return invalid(`The value of '${secretName}' must not hold a NUL character.`);
    // A value on one line can be hidden line by line in what a server writes.
    if (/[\r\n]/.test(value)) return invalid(`The value of '${secretName}' must be on one line.`);
    values.set(secretName, new Secret(value));
  }
  // Checked here, before any secret is stored: a refusal later would leave the secret store changed.
  if (kind === "header") {
    for (const headerName of input.secretNames) if (tokamaSetsHeader(headerName)) return invalid(`Tokama sets the header '${headerName}' itself.`);
  }
  const extras = { ...(input.account === undefined ? {} : { account: input.account }), ...(input.localAiOnly === true ? { local_ai_only: true } : {}) };
  if (input.server.transport === "stdio") {
    const command = input.server.command.trim();
    if (command === "" || /\p{Cc}/u.test(command) || command.startsWith("-")) return invalid("The command must be a program name or path on one line, not starting with '-'.");
    if (input.server.args.some((arg) => arg.includes("\0"))) return invalid("An argument must not hold a NUL character.");
    const env = input.server.env ?? {};
    const warnings = new Set<string>();
    for (const arg of input.server.args) {
      const warning = credentialInValueWarning("argument", arg);
      if (warning !== undefined) warnings.add(warning);
    }
    for (const [envName, value] of Object.entries(env)) {
      const problem = secretLookingProblem(envName, "environment variable");
      if (problem !== undefined) return invalid(problem);
      if (value.includes("\0")) return invalid(`The value of '${envName}' must not hold a NUL character.`);
      if (keys.value.has(envName)) return invalid(`'${envName}' is in env and in the list of secrets. Keep it as a secret only.`);
      const warning = credentialInValueWarning("environment variable", value);
      if (warning !== undefined) warnings.add(warning);
    }
    return ok({
      kind,
      keys: keys.value,
      values,
      warnings: [...warnings],
      fields: {
        name,
        transport: "stdio",
        command,
        ...(input.server.args.length > 0 ? { args: [...input.server.args] } : {}),
        ...(Object.keys(env).length > 0 ? { env: { ...env } } : {}),
        ...(input.secretNames.length > 0 ? { secret_env: [...input.secretNames] } : {}),
        ...extras,
      },
    });
  }
  const url = input.server.url.trim();
  const problem = urlProblem(url);
  if (problem !== undefined) return invalid(problem);
  return ok({
    kind,
    keys: keys.value,
    values,
    warnings: [],
    fields: { name, transport: "http", url, ...(input.secretNames.length > 0 ? { secret_headers: [...input.secretNames] } : {}), ...extras },
  });
}

/** The fields that make up the server itself. A change to any of them makes the old listing stale. */
const SERVER_FIELDS = ["transport", "command", "args", "env", "secret_env", "url", "secret_headers"] as const;
/** A field in a form that does not depend on order, and where an absent list or map equals an empty one. */
function normalized(key: (typeof SERVER_FIELDS)[number], value: unknown): string {
  switch (key) {
    case "env":
      return JSON.stringify(Object.entries((value ?? {}) as Record<string, string>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    case "secret_env":
    case "secret_headers":
      return JSON.stringify([...new Set((value ?? []) as string[])].sort());
    case "args":
      return JSON.stringify(value ?? []);
    default:
      return JSON.stringify(value ?? null);
  }
}
const sameServer = (entry: ConnectionEntry, fields: Readonly<Record<string, unknown>>): boolean =>
  SERVER_FIELDS.every((key) => normalized(key, (entry as Record<string, unknown>)[key]) === normalized(key, fields[key]));

/** The reason the secret store gives, in a sentence for the person; never a value. */
const storeReason = (message: string): string => `The OS secret store cannot be used now: ${message}`;

async function storeCheck(options: ConnectionsOptions): Promise<Result<void, ConnectionsError>> {
  const problem = await secretStoreProblem(options);
  return problem === undefined ? ok(undefined) : refused("invalid_state", `${storeReason(problem)} Nothing was stored.`);
}

/** Stores each value. With `undo`, a failure deletes the ones this call stored (right for a new connection, not for a replaced secret). */
async function setSecrets(options: ConnectionsOptions, id: string, checked: Checked, undo: boolean): Promise<Result<void, ConnectionsError>> {
  const done: string[] = [];
  for (const [name, value] of checked.values) {
    const stored = await options.secrets.set(refOf(id, checked.keys.get(name)!), value);
    if (!stored.ok) {
      if (undo) await deleteKeys(options, id, done.map((doneName) => checked.keys.get(doneName)!));
      return refused("invalid_state", `The secret '${name}' could not be stored: ${stored.error.message}`);
    }
    done.push(name);
  }
  return ok(undefined);
}

async function deleteKeys(options: ConnectionsOptions, id: string, keys: readonly string[]): Promise<Result<void, ConnectionsError>> {
  for (const key of keys) {
    const deleted = await options.secrets.delete(refOf(id, key));
    if (!deleted.ok) return refused("invalid_state", `A secret could not be deleted from the OS secret store: ${deleted.error.message}`);
  }
  return ok(undefined);
}

// ---- use cases ----

export async function addConnection(options: ConnectionsOptions, input: ConnectionInput & { readonly id: string }): Promise<Result<SavedConnection, ConnectionsError>> {
  const id = input.id.trim();
  if (!ConnectionIdSchema.safeParse(id).success) return invalid("The id must be lowercase letters, digits and hyphens (at most 64). It is the server name an AI tool sees, and it cannot change later.");
  const checked = check(input);
  if (!checked.ok) return checked;
  for (const name of input.secretNames) if (!checked.value.values.has(name)) return invalid(`Give a value for the secret '${name}'.`);
  const file = await readFile(options);
  if (!file.ok) return file;
  if (file.value.entries.some((entry) => entry.id === id)) return refused("already_exists", `A connection with the id '${id}' already exists.`);
  if (file.value.entries.length >= MAX_CONNECTIONS) return invalid(`At most ${MAX_CONNECTIONS} connections.`);
  // A connection with no secret stores nothing, so a store that cannot be used does not matter to it.
  const open = checked.value.values.size > 0 ? await storeCheck(options) : ok(undefined);
  if (!open.ok) return open;
  const stored = await setSecrets(options, id, checked.value, true);
  if (!stored.ok) return stored;

  const doc = editableDocument(file.value);
  const list = connectionList(doc);
  if (list === undefined) {
    await deleteKeys(options, id, [...checked.value.keys.values()]);
    return refused("invalid_config", `${CONNECTIONS_FILE} has no connections list.`);
  }
  list.flow = false;
  list.items.push(doc.createNode({ id, ...checked.value.fields }));
  const written = await writeConnections(file.value.path, doc);
  if (!written.ok) {
    // The entry is not in the file, so the secrets just stored would be left behind with no owner.
    await deleteKeys(options, id, [...checked.value.keys.values()]);
    return written;
  }
  return savedView(options, id, checked.value.warnings);
}

async function savedView(options: ConnectionsOptions, id: string, warnings: readonly string[]): Promise<Result<SavedConnection, ConnectionsError>> {
  const view = await viewById(options, id);
  return view.ok ? ok({ connection: view.value, warnings }) : view;
}

/** The connection `id` as it is in the file now. */
export async function viewById(options: ConnectionsOptions, id: string): Promise<Result<ConnectionView, ConnectionsError>> {
  const file = await readFile(options);
  if (!file.ok) return file;
  const entry = file.value.entries.find((candidate) => candidate.id === id);
  return entry === undefined ? refused("not_found", `No connection has the id '${id}'.`) : ok(await viewOf(options, entry));
}

/** The entry's place in the document, or why it is not there. */
function entryNode(file: ConnectionsFile, doc: ReturnType<typeof editableDocument>, id: string) {
  const index = file.entries.findIndex((entry) => entry.id === id);
  const list = connectionList(doc);
  const node = list?.items[index];
  return index < 0 || list === undefined || !isMap(node) ? undefined : { index, list, map: node };
}

export async function editConnection(options: ConnectionsOptions, id: string, input: ConnectionInput): Promise<Result<SavedConnection, ConnectionsError>> {
  const checked = check(input);
  if (!checked.ok) return checked;
  const file = await readFile(options);
  if (!file.ok) return file;
  const current = file.value.entries.find((entry) => entry.id === id);
  if (current === undefined) return refused("not_found", `No connection has the id '${id}'.`);
  const doc = editableDocument(file.value);
  const place = entryNode(file.value, doc, id);
  if (place === undefined) return refused("invalid_config", `${CONNECTIONS_FILE} has no connections list.`);

  // A name that was not a secret before has no stored value to keep: it needs one now.
  const before = new Set(secretNamesOf(current));
  const sameKind = kindOf(current) === checked.value.kind;
  for (const name of input.secretNames) if (!checked.value.values.has(name) && !(sameKind && before.has(name))) return invalid(`Give a value for the secret '${name}'.`);
  // Keys of the old secrets that stay under the same key are kept; the others are deleted.
  const oldKeys = keysOf(current);
  const staying = new Set(sameKind ? [...checked.value.keys.values()] : []);
  const dropped = [...oldKeys.values()].filter((key) => !staying.has(key));
  // The store matters only when this edit stores or deletes a secret.
  const open = checked.value.values.size > 0 || dropped.length > 0 ? await storeCheck(options) : ok(undefined);
  if (!open.ok) return open;
  const stored = await setSecrets(options, id, checked.value, false);
  if (!stored.ok) return stored;

  // The listing belongs to the server it came from: another server starts with none, and nothing ticked.
  const keepListing = sameServer(current, checked.value.fields);
  syncMap(doc, place.map, {
    id,
    ...checked.value.fields,
    ...(keepListing && current.tools !== undefined ? { tools: current.tools } : {}),
    ...(keepListing && current.ticked !== undefined && current.ticked.length > 0 ? { ticked: current.ticked } : {}),
    ...(keepListing && current.tested !== undefined ? { tested: current.tested } : {}),
    ...(keepListing && current.new_tools !== undefined ? { new_tools: current.new_tools } : {}),
    ...(keepListing && current.gone_tools !== undefined ? { gone_tools: current.gone_tools } : {}),
  });
  const written = await writeConnections(file.value.path, doc);
  if (!written.ok) {
    // Values stored for names the file did not list before have no owner now.
    await deleteKeys(options, id, [...checked.value.values.keys()].filter((name) => !before.has(name) || !sameKind).map((name) => checked.value.keys.get(name)!));
    return written;
  }
  // The file no longer names the dropped secrets, so they go only now: a failed write keeps the old ones in use.
  const deleted = await deleteKeys(options, id, dropped);
  return savedView(options, id, deleted.ok ? checked.value.warnings : [...checked.value.warnings, `The connection is saved, but a secret it no longer uses could not be deleted from the OS secret store. ${deleted.error.message}`]);
}

/** Deletes the connection's secrets from the OS secret store, then its entry. A secret that cannot be deleted stops the removal: nothing is left behind unseen. */
export async function removeConnection(options: ConnectionsOptions, id: string): Promise<Result<void, ConnectionsError>> {
  const file = await readFile(options);
  if (!file.ok) return file;
  const current = file.value.entries.find((entry) => entry.id === id);
  if (current === undefined) return refused("not_found", `No connection has the id '${id}'.`);
  const doc = editableDocument(file.value);
  const place = entryNode(file.value, doc, id);
  if (place === undefined) return refused("invalid_config", `${CONNECTIONS_FILE} has no connections list.`);
  const deleted = await deleteKeys(options, id, [...keysOf(current).values()]);
  if (!deleted.ok) return refused("invalid_state", `${deleted.error.message} The connection is not removed.`);
  place.list.items.splice(place.index, 1);
  const written = await writeConnections(file.value.path, doc);
  return written.ok ? ok(undefined) : written;
}

/** Every connection in the file, as a client reads them, and why the secret store cannot be used when it cannot. */
export async function listConnections(options: ConnectionsOptions): Promise<Result<{ connections: ConnectionView[]; secretStore?: { message: string } }, ConnectionsError>> {
  const file = await readFile(options);
  if (!file.ok) return file;
  const problem = await secretStoreProblem(options);
  const connections = await Promise.all(file.value.entries.map((entry) => viewOf(options, entry)));
  return ok({ connections, ...(problem === undefined ? {} : { secretStore: { message: cutText(problem, 1000) } }) });
}

/** Replaces the ticked tools; every name must be in the last listing. */
export async function setConnectionTools(options: ConnectionsOptions, id: string, ticked: readonly string[]): Promise<Result<ConnectionView, ConnectionsError>> {
  const file = await readFile(options);
  if (!file.ok) return file;
  const current = file.value.entries.find((entry) => entry.id === id);
  if (current === undefined) return refused("not_found", `No connection has the id '${id}'.`);
  const checked = checkTicks((current.tools ?? []).map((tool) => tool.name), ticked);
  if (!checked.ok) return invalid(checked.error);
  const doc = editableDocument(file.value);
  const place = entryNode(file.value, doc, id);
  if (place === undefined) return refused("invalid_config", `${CONNECTIONS_FILE} has no connections list.`);
  const rest = Object.fromEntries(Object.entries(current).filter(([key]) => key !== "ticked"));
  syncMap(doc, place.map, { ...rest, ...(checked.value.length > 0 ? { ticked: checked.value } : {}) });
  const written = await writeConnections(file.value.path, doc);
  return written.ok ? viewById(options, id) : written;
}

export interface TestOptions extends ConnectionsOptions {
  /** The connector that reaches one server. The engine gives the MCP adapter; tests give a fake. */
  readonly connect: (target: ConnectorTarget) => Connector;
  /** Ends the Test after this long, whatever the connector does. Default 25 s. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Runs `change` while no other change to the file runs. Default: at once. */
  readonly exclusive?: <T>(change: () => Promise<T>) => Promise<T>;
}

/**
 * Starts the connection's server, lists its tools, stops it, and stores the listing and the result.
 * A Test that fails is a result too: the connection comes back with `tested.ok` false and the one
 * plain reason, and the earlier listing stays. `gone` names the tools that were ticked and are not listed now.
 */
export async function testConnection(options: TestOptions, id: string): Promise<Result<{ connection: ConnectionView; gone: string[] }, ConnectionsError>> {
  const file = await readFile(options);
  if (!file.ok) return file;
  const entry = file.value.entries.find((candidate) => candidate.id === id);
  if (entry === undefined) return refused("not_found", `No connection has the id '${id}'.`);

  const secrets = new Map<string, Secret>();
  const keys = keysOf(entry);
  let failure: string | undefined;
  for (const name of secretNamesOf(entry)) {
    const got = await options.secrets.get(refOf(id, keys.get(name) ?? ""));
    if (got.ok) secrets.set(name, got.value);
    else {
      failure = got.error.code === "not_found" ? `The secret '${name}' is not stored. Edit the connection and enter it again.` : storeReason(got.error.message);
      break;
    }
  }
  const values = [...secrets.values()];
  const clock = options.clock ?? systemClock;
  let listing: readonly { name: string; description: string; readHint?: true }[] | undefined;
  let output: string | undefined;
  let tookMs: number | undefined;
  if (failure === undefined) {
    const target: ConnectorTarget =
      entry.transport === "stdio"
        ? { transport: "stdio", command: entry.command, args: entry.args ?? [], env: entry.env ?? {}, secrets: Object.fromEntries(secrets) }
        : { transport: "http", url: entry.url, secrets: Object.fromEntries(secrets) };
    const signal = AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? 25_000), ...(options.signal === undefined ? [] : [options.signal])]);
    const started = clock.now();
    const listed = await options.connect(target).listTools(signal);
    tookMs = Math.max(0, clock.now() - started);
    if (listed.ok) listing = listed.value;
    else {
      failure = listed.error.message;
      output = listed.error.output;
    }
  }
  // Server text is scrubbed here again, whatever the connector did: no secret value is stored or returned.
  const clean = (text: string, max = MAX_TEST_REASON) => cutText(scrubTokens(scrubSecrets(text, values)), max);
  let tools: ConnectionTool[] | undefined;
  if (listing !== undefined) {
    const named = listing.map((tool) => tool.name);
    if (values.some((secret) => named.some((name) => name.includes(secret.reveal())))) failure = "The server listed a tool whose name holds a secret.";
    else tools = listing.map((tool) => ({ name: tool.name, description: cutText(scrubSecrets(tool.description, values), 300), ...(tool.readHint === true ? { readHint: true as const } : {}) }));
  }

  const save = async (): Promise<Result<{ connection: ConnectionView; gone: string[] }, ConnectionsError>> => {
    const fresh = await readFile(options);
    if (!fresh.ok) return fresh;
    const now = fresh.value.entries.find((candidate) => candidate.id === id);
    // Removed or edited while the Test ran: its result belongs to a server that is not there.
    if (now === undefined) return refused("not_found", `The connection '${id}' was removed while it was tested.`);
    if (!sameServer(now, entry as Record<string, unknown>)) return refused("invalid_state", `The connection '${id}' was changed while it was tested. Test it again.`);
    const doc = editableDocument(fresh.value);
    const place = entryNode(fresh.value, doc, id);
    if (place === undefined) return refused("invalid_config", `${CONNECTIONS_FILE} has no connections list.`);
    const at = clock.now();
    let gone: string[] = [];
    let next: Record<string, unknown> = { ...(now as Record<string, unknown>) };
    if (tools !== undefined) {
      const applied = applyListing(now.ticked ?? [], tools, now.tools?.map((tool) => tool.name));
      gone = applied.gone;
      next = {
        ...next,
        tools: applied.tools.map((tool) => ({ name: tool.name, ...(tool.description === "" ? {} : { description: tool.description }), ...(tool.readHint === true ? { read_hint: true } : {}) })),
        ticked: applied.ticked.length > 0 ? applied.ticked : undefined,
        new_tools: applied.added.length > 0 ? applied.added : undefined,
        gone_tools: applied.gone.length > 0 ? applied.gone : undefined,
        tested: { at, ok: true, ...(tookMs === undefined ? {} : { took_ms: tookMs }) },
      };
    } else {
      // A failed Test changes no listing, so what the last good one found stays.
      const said = output === undefined ? "" : clean(output, MAX_TEST_OUTPUT).trim();
      next = {
        ...next,
        tested: { at, ok: false, ...(tookMs === undefined ? {} : { took_ms: tookMs }), reason: clean(failure ?? "The test failed."), ...(said === "" ? {} : { output: said }) },
      };
    }
    syncMap(doc, place.map, Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)));
    const written = await writeConnections(fresh.value.path, doc);
    if (!written.ok) return written;
    const view = await viewById(options, id);
    return view.ok ? ok({ connection: view.value, gone }) : view;
  };
  return (options.exclusive ?? ((change) => change()))(save);
}

