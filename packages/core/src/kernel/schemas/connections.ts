// What the engine API says about connections: the records a client reads and the fields a client
// sends. Secret values appear only in the fields of add_connection and edit_connection, which go
// inward; no record, event or error carries one.
import { z } from "zod";
import { ConnectionIdSchema, EpochMsSchema, WorkflowRefSchema } from "./ids.js";

const label = z.string().min(1).max(100);

/** The type label every connection has today: Tokama's connections are MCP servers. */
export const CONNECTION_TYPE = "MCP server";

/** Environment variable names that may hold a secret. They start with a letter, so the secret's key can be derived from the name. */
export const SecretEnvNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,59}$/, "must be an environment variable name: letters, digits and _, starting with a letter");
/** HTTP header names that may hold a secret. */
export const SecretHeaderNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,59}$/, "must be a header name: letters, digits and -");

/** The most characters of a secret value in a command; the store holds at most 1536 bytes. */
export const MAX_SECRET_VALUE_CHARS = 1536;
export const MAX_CONNECTION_TOOLS = 200;
export const MAX_TOOL_DESCRIPTION = 300;
export const MAX_TOOL_NAME = 128;
export const MAX_TEST_REASON = 600;
/** The most characters of a failed Test's server output. */
export const MAX_TEST_OUTPUT = 1000;

/** A tool name as the server gives it. Ticked names reach an AI CLI's allow list, so the set of characters is small. */
export const ToolNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/, "must be a tool name: letters, digits, _, - and .");

/** What a Test stores of one tool. Text from the server: shown as text only, never put in a prompt. */
export const ConnectionToolSchema = z.strictObject({
  name: ToolNameSchema,
  /** The server's own description, as plain text cut to 300 characters; empty when it gave none. */
  description: z.string().max(MAX_TOOL_DESCRIPTION),
  /** The server's own annotation says the tool only reads. A claim of the server: it never ticks anything. */
  readHint: z.literal(true).optional(),
});

/** One secret of a connection: the variable or header it belongs to, and what the OS secret store says. */
export const ConnectionSecretSchema = z.strictObject({
  name: z.string().min(1).max(100),
  hasSecret: z.boolean(),
  /** The secret store could not be asked (a locked keyring): `hasSecret` is false only because nothing is known. */
  locked: z.literal(true).optional(),
});

const stdioTransport = z.strictObject({
  kind: z.literal("stdio"),
  command: z.string().min(1).max(500),
  args: z.array(z.string().max(1000)).max(50),
  /** Plain environment values. Secret ones are in `secretEnv`, by name only. */
  env: z.record(SecretEnvNameSchema, z.string().max(2000)),
  secretEnv: z.array(ConnectionSecretSchema).max(20),
});
const httpTransport = z.strictObject({
  kind: z.literal("http"),
  url: z.string().min(1).max(2000),
  secretHeaders: z.array(ConnectionSecretSchema).max(20),
});

/** The result of the last Test: when, how long it took, and the plain reason it failed. */
export const ConnectionTestSchema = z.strictObject({
  at: EpochMsSchema,
  ok: z.boolean(),
  /** How long the Test took, from the start of the server to its answer or failure. Absent for a result stored before this was recorded. */
  tookMs: z.int().nonnegative().optional(),
  /** Why the Test failed, as one plain sentence of Tokama's own; absent when it passed. */
  reason: z.string().min(1).max(MAX_TEST_REASON).optional(),
  /** What the server itself said when the Test failed: scrubbed, cut, line breaks kept. Text from the server, shown as text only. Absent when it said nothing. */
  output: z.string().min(1).max(MAX_TEST_OUTPUT).optional(),
});

/** A workflow that names a connection, and the names of its steps that do. */
export const ConnectionUsedBySchema = z.strictObject({
  workflowId: WorkflowRefSchema,
  steps: z.array(z.string().min(1).max(100)).max(100),
});

export const ConnectionSchema = z.strictObject({
  id: ConnectionIdSchema,
  name: label,
  type: z.literal(CONNECTION_TYPE),
  transport: z.discriminatedUnion("kind", [stdioTransport, httpTransport]),
  /** The person said the key or account behind this connection can only read. Tokama never sets or checks it. */
  account: z.literal("read-only").optional(),
  /** No result of this connection may reach a cloud AI service. */
  localAiOnly: z.literal(true).optional(),
  /** The last listing of the server's tools; empty before the first Test. */
  tools: z.array(ConnectionToolSchema).max(MAX_CONNECTION_TOOLS),
  /** The tool names an agent step may call: a subset of `tools`. */
  ticked: z.array(ToolNameSchema).max(MAX_CONNECTION_TOOLS),
  tested: ConnectionTestSchema.optional(),
  /** Tools the last successful Test found that the Test before it did not list, and that are still unticked. Absent when there are none (and for the first Test, where every tool is new). */
  newTools: z.array(ToolNameSchema).max(MAX_CONNECTION_TOOLS).optional(),
  /** Ticked tools the last successful Test did not find any more. They are no longer ticked. Absent when there are none. */
  goneTools: z.array(ToolNameSchema).max(MAX_CONNECTION_TOOLS).optional(),
  usedBy: z.array(ConnectionUsedBySchema).max(200),
  /** Set only on the fake engine's sample connections: they are not in connections.yaml, so they cannot be edited or removed. */
  sample: z.literal(true).optional(),
});

/** The connections as the `connections` query returns them, and the reason the OS secret store cannot be used when it cannot. */
export const ConnectionsResultSchema = z.strictObject({
  connections: z.array(ConnectionSchema).max(200),
  /** Absent when the secret store works. While it is set, a change that stores or deletes a secret is refused. */
  secretStore: z.strictObject({ message: z.string().min(1).max(1000) }).optional(),
});

const connectionServer = z.discriminatedUnion("transport", [
  z.strictObject({
    transport: z.literal("stdio"),
    /** A program name or path, started without a shell. */
    command: z.string().min(1).max(500),
    args: z.array(z.string().max(1000)).max(50),
    env: z.record(SecretEnvNameSchema, z.string().max(2000)).optional(),
  }),
  z.strictObject({ transport: z.literal("http"), url: z.string().min(1).max(2000) }),
]);

/** The fields add_connection and edit_connection share. */
export const ConnectionFields = {
  name: label,
  server: connectionServer,
  /** The environment variable names (stdio) or header names (http) whose values are secrets. Every name listed keeps its stored value unless `secrets` gives a new one. */
  secretNames: z.array(z.string().max(100)).max(20),
  /** Secret values to store now, by name; every name must be in `secretNames`. They go inward only: no reply, event, log or record carries one. */
  secrets: z.record(z.string().max(100), z.string().min(1).max(MAX_SECRET_VALUE_CHARS)).optional(),
  account: z.literal("read-only").optional(),
  localAiOnly: z.boolean().optional(),
};

export const TestConnectionResultSchema = z.strictObject({
  connection: ConnectionSchema,
  /** Tools that were ticked and are no longer listed by the server: removed from `ticked`. */
  gone: z.array(ToolNameSchema).max(MAX_CONNECTION_TOOLS),
});

export type Connection = z.output<typeof ConnectionSchema>;
export type ConnectionTool = z.output<typeof ConnectionToolSchema>;
export type ConnectionsResult = z.output<typeof ConnectionsResultSchema>;
export type TestConnectionResult = z.output<typeof TestConnectionResultSchema>;
