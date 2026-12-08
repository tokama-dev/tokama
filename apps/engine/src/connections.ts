// The engine's side of connections: the five commands and the `connections` query, over the
// connections slice and the MCP connector. Changes to connections.yaml run one at a time.
// No secret value is logged or put in a reply: a command's `secrets` go to the slice and stop there.
import {
  addConnection,
  connectionTarget,
  connectorAdapter,
  editConnection,
  formatConnectionsProblem,
  recordSentTo,
  listConnections,
  loadConnections,
  removeConnection,
  setConnectionTools,
  summariesOf,
  testConnection,
  type Command,
  type Connection,
  type ConnectionInput,
  type ConnectionsForRuns,
  type ConnectionsError,
  type ConnectionsOptions,
  type ConnectionSummary,
  type ConnectionView,
  type Connector,
  type ConnectorAdapter,
  type ConnectorTarget,
  type ProcessRunner,
  type Result,
  type SecretStore,
  type WorkflowSummary,
} from "@tokama/core";
import { sampleConnections } from "./sample/connections.js";

type ConnectionCommand = Extract<Command, { type: "add_connection" | "edit_connection" | "remove_connection" | "test_connection" | "set_connection_tools" }>;
export type ConnectionReply = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } };

export const isConnectionCommand = (command: Command): command is ConnectionCommand =>
  command.type === "add_connection" || command.type === "edit_connection" || command.type === "remove_connection" || command.type === "test_connection" || command.type === "set_connection_tools";

export interface ConnectionsEngineOptions {
  /** Tokama's home folder; absent: the engine stores nothing and the commands are refused. */
  readonly home: string | undefined;
  readonly secrets: SecretStore;
  readonly runner: ProcessRunner;
  /** Environment every stdio server gets besides the allowlist, such as the PATH of the person's tools. */
  readonly baseEnv?: Readonly<Record<string, string>>;
  /** Fake engine mode: the sample connections are served and cannot be changed. */
  readonly sample: boolean;
  /** The workflows as `setup` lists them, to say which use a connection. */
  readonly workflows: () => Promise<readonly WorkflowSummary[]>;
  /** Called after each change: the engine reads its config again and tells its clients. */
  readonly changed: () => Promise<void>;
  /** Tests give a connector of their own. */
  readonly connect?: (target: ConnectorTarget) => Connector;
  /** The connector adapter to use; a key set to undefined means a build without one. Absent key: the adapter this build has. */
  readonly adapter?: ConnectorAdapter | undefined;
  readonly clock?: ConnectionsOptions["clock"];
  readonly log: (message: string) => void;
}

const fail = (code: string, message: string): ConnectionReply => ({ ok: false, error: { code, message } });
const failed = (error: ConnectionsError): ConnectionReply => fail(error.code, error.message);

/** The workflows and steps that name a connection. */
export function usedByOf(workflows: readonly WorkflowSummary[], id: string): Connection["usedBy"] {
  return workflows.flatMap((workflow) => {
    const steps = workflow.steps.filter((step) => step.uses?.some((use) => use.connectionId === id) === true).map((step) => step.name);
    return workflow.connections.some((use) => use.connectionId === id) || steps.length > 0 ? [{ workflowId: workflow.id, steps }] : [];
  });
}

export class ConnectionsEngine {
  /** One change to connections.yaml at a time: two adds cannot both read the file before either writes. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ConnectionsEngineOptions) {}

  private exclusive = <T>(change: () => Promise<T>): Promise<T> => {
    const run = this.queue.then(change);
    this.queue = run.catch(() => undefined);
    return run;
  };

  private slice(home: string): ConnectionsOptions {
    return { tokamaHome: home, secrets: this.options.secrets, ...(this.options.clock === undefined ? {} : { clock: this.options.clock }) };
  }

  private async withUsedBy(view: ConnectionView): Promise<Connection> {
    return { ...view, usedBy: usedByOf(await this.options.workflows(), view.id) };
  }

  /** What `setup` lists of connections.yaml. A file with problems lists none (the engine reports it as a config problem). */
  async summaries(): Promise<ConnectionSummary[]> {
    const own = this.options.home === undefined ? undefined : await loadConnections(this.options.home);
    return own?.ok === true ? summariesOf(own.value.entries) : [];
  }

  /** What the run loop needs of the stored connections, read fresh at each use: a switch turned on a second ago counts. */
  runPort(): ConnectionsForRuns {
    const { home } = this.options;
    return {
      list: async () => {
        const own = home === undefined ? undefined : await loadConnections(home);
        // A file that cannot be read is not an empty list: the run loop would then see every Local AI only switch as off.
        if (own !== undefined && !own.ok) throw new Error(own.error.map(formatConnectionsProblem).join("; "));
        return own === undefined ? [] : own.value.entries.map((entry) => ({ id: entry.id, name: entry.name, localAiOnly: entry.local_ai_only === true, ticked: [...(entry.ticked ?? [])], listed: (entry.tools ?? []).map((tool) => tool.name), sentTo: [...(entry.sent_to ?? [])] }));
      },
      target: async (id) => (home === undefined ? { ok: false, error: `The connection '${id}' is not set up on this computer.` } : connectionTarget(this.slice(home), id)),
      recordSentTo: async (id, key) => {
        if (home === undefined) return;
        const recorded = await this.exclusive(() => recordSentTo(this.slice(home), id, key));
        if (!recorded.ok) this.options.log(`could not record where results of connection ${id} went: ${recorded.error.message}`);
      },
    };
  }

  /** The `connections` query. */
  async list(): Promise<ConnectionReply> {
    const sample = this.options.sample ? await Promise.all(sampleConnections.map((connection) => this.withUsedBy(connection))) : [];
    if (this.options.home === undefined) return { ok: true, data: { connections: sample } };
    const listed = await listConnections(this.slice(this.options.home));
    if (!listed.ok) return failed(listed.error);
    const connections = [...sample, ...(await Promise.all(listed.value.connections.map((view) => this.withUsedBy(view))))];
    return { ok: true, data: { connections, ...(listed.value.secretStore === undefined ? {} : { secretStore: listed.value.secretStore }) } };
  }

  async command(command: ConnectionCommand): Promise<ConnectionReply> {
    const { home } = this.options;
    if (home === undefined) return fail("not_implemented", "this engine has no Tokama home folder for connections.yaml");
    const id = command.type === "add_connection" ? command.id.trim() : command.connectionId;
    if (this.options.sample && sampleConnections.some((sample) => sample.id === id)) {
      return command.type === "add_connection" ? fail("already_exists", `The id '${id}' is taken by a sample connection. Pick another id.`) : fail("not_found", `'${id}' is a sample connection; it isn't in connections.yaml, so it can't be changed.`);
    }
    const slice = this.slice(home);
    const input = (): ConnectionInput => {
      const { name, server, secretNames, secrets, account, localAiOnly } = command as Extract<ConnectionCommand, { type: "add_connection" | "edit_connection" }>;
      return { name, server, secretNames, secrets, account, localAiOnly };
    };
    let viewed: Result<ConnectionView, ConnectionsError> | undefined;
    let data: unknown;
    switch (command.type) {
      case "add_connection":
        viewed = await this.exclusive(() => addConnection(slice, { id, ...input() }));
        break;
      case "edit_connection":
        viewed = await this.exclusive(() => editConnection(slice, id, input()));
        break;
      case "set_connection_tools":
        viewed = await this.exclusive(() => setConnectionTools(slice, id, command.ticked));
        break;
      case "remove_connection": {
        const removed = await this.exclusive(() => removeConnection(slice, id));
        if (!removed.ok) return failed(removed.error);
        data = null;
        break;
      }
      case "test_connection": {
        const adapter = "adapter" in this.options ? this.options.adapter : connectorAdapter;
        const connect =
          this.options.connect ??
          (adapter === undefined ? undefined : (target: ConnectorTarget) => adapter.createConnector(target, { runner: this.options.runner, ...(this.options.baseEnv === undefined ? {} : { baseEnv: this.options.baseEnv }) }));
        if (connect === undefined) return fail("not_implemented", "This build of Tokama has no connector for MCP servers, so a connection can't be tested.");
        const tested = await testConnection({ ...slice, connect, exclusive: this.exclusive }, id);
        if (!tested.ok) return failed(tested.error);
        data = { connection: await this.withUsedBy(tested.value.connection), gone: tested.value.gone };
        break;
      }
    }
    if (viewed !== undefined) {
      if (!viewed.ok) return failed(viewed.error);
      data = { connection: await this.withUsedBy(viewed.value) };
    }
    this.options.log(`${{ add_connection: "added", edit_connection: "edited", remove_connection: "removed", test_connection: "tested", set_connection_tools: "ticked tools of" }[command.type]} connection ${id}`);
    await this.options.changed();
    return { ok: true, data };
  }
}
