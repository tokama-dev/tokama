// Versioned schemas for records and engine API messages.
// Stored records carry `schemaVersion`; API messages carry `apiVersion`.
import type { Result } from "../result/index.js";
import { upgradeLegacyItemEvent } from "./legacy-item-log.js";
import {
  type ApprovalPayload,
  ApprovalPayloadSchema,
  type ClientMessage,
  ClientMessageSchema,
  type Command,
  type CommandResult,
  CommandResultSchemas,
  CommandSchema,
  type CommandType,
  type EngineMessage,
  EngineMessageSchema,
  type HandshakeReply,
  HandshakeReplySchema,
  type HelloMessage,
  HelloMessageSchema,
  type OpeningMessage,
  OpeningMessageSchema,
  type Query,
  type QueryResult,
  QueryResultSchemas,
  QuerySchema,
  type QueryType,
  type ServerMessage,
  ServerMessageSchema,
  type ShutdownReply,
  ShutdownReplySchema,
} from "./api.js";
import {
  type AgentId,
  AgentIdSchema,
  type CallId,
  CallIdSchema,
  type DecisionId,
  DecisionIdSchema,
  type ItemId,
  ItemIdSchema,
  type WorkflowId,
  WorkflowIdSchema,
} from "./ids.js";
import { type ItemRecord, ItemRecordSchema } from "./item.js";
import { type WorkflowRecord, WorkflowRecordSchema } from "./workflow.js";
import { migrateWorkflowRecord, type WorkflowRecordError } from "./workflow-migrate.js";
import { type ItemEvent, ItemEventSchema } from "./item-log.js";
import { type ParseError, parseWith } from "./parse.js";

export * from "./activity.js";
export * from "./agents.js";
export * from "./ai-clis.js";
export * from "./attempt-files.js";
export * from "./attempt-lines.js";
export * from "./api.js";
export * from "./connections.js";
export * from "./diagnostics.js";
export * from "./diff.js";
export * from "./helpers.js";
export * from "./ids.js";
export * from "./item.js";
export * from "./item-log.js";
export * from "./usage.js";
export * from "./machine.js";
export * from "./setup.js";
export * from "./workflow.js";
export * from "./workflow-files.js";
export * from "./workflow-inputs.js";
export * from "./workflow-migrate.js";
export { parseWith, type ParseError, type ParseIssue } from "./parse.js";

export const parseClientMessage = (input: unknown): Result<ClientMessage, ParseError> => parseWith(ClientMessageSchema, input);
export const parseServerMessage = (input: unknown): Result<ServerMessage, ParseError> => parseWith(ServerMessageSchema, input);
export const parseEngineMessage = (input: unknown): Result<EngineMessage, ParseError> => parseWith(EngineMessageSchema, input);
/** Parses a query on its own, e.g. one a desktop renderer asks for through the preload bridge. */
export const parseQuery = (input: unknown): Result<Query, ParseError> => parseWith(QuerySchema, input);
/** Parses a command on its own, e.g. one a desktop renderer sends through the preload bridge. */
export const parseCommand = (input: unknown): Result<Command, ParseError> => parseWith(CommandSchema, input);
/** Parses the text an approved command was signed over. */
export const parseApprovalPayload = (input: unknown): Result<ApprovalPayload, ParseError> => parseWith(ApprovalPayloadSchema, input);
export const parseHelloMessage =(input: unknown): Result<HelloMessage, ParseError> => parseWith(HelloMessageSchema, input);
export const parseHandshakeReply = (input: unknown): Result<HandshakeReply, ParseError> => parseWith(HandshakeReplySchema, input);
/** Parses a client's first message: a hello or a shutdown request. */
export const parseOpeningMessage = (input: unknown): Result<OpeningMessage, ParseError> => parseWith(OpeningMessageSchema, input);
export const parseShutdownReply = (input: unknown): Result<ShutdownReply, ParseError> => parseWith(ShutdownReplySchema, input);
/** Parses a successful reply's data for the query type that asked for it. */
export function parseQueryResult<T extends QueryType>(type: T, data: unknown): Result<QueryResult<T>, ParseError> {
  // The schema map is indexed by a generic key, which TypeScript widens to the union of schemas.
  return parseWith(QueryResultSchemas[type], data) as Result<QueryResult<T>, ParseError>;
}
/** Parses a successful reply's data for the command type that sent it. */
export function parseCommandResult<T extends CommandType>(type: T, data: unknown): Result<CommandResult<T>, ParseError> {
  return parseWith(CommandResultSchemas[type], data) as Result<CommandResult<T>, ParseError>;
}
export const parseItemRecord = (input: unknown): Result<ItemRecord, ParseError> => parseWith(ItemRecordSchema, input);
/** Parses a stored workflow record, upgrading an older schema version first. */
export const parseWorkflowRecord = (input: unknown): Result<WorkflowRecord, WorkflowRecordError> => {
  const migrated = migrateWorkflowRecord(input);
  return migrated.ok ? parseWith(WorkflowRecordSchema, migrated.value) : migrated;
};
/** Parses one line of an item's event log, already decoded from JSON; the old keys of a development log are read as the new ones. */
export const parseItemEvent = (input: unknown): Result<ItemEvent, ParseError> => parseWith(ItemEventSchema, upgradeLegacyItemEvent(input));

export const parseWorkflowId = (input: unknown): Result<WorkflowId, ParseError> => parseWith(WorkflowIdSchema, input);
export const parseAgentId = (input: unknown): Result<AgentId, ParseError> => parseWith(AgentIdSchema, input);
export const parseItemId = (input: unknown): Result<ItemId, ParseError> => parseWith(ItemIdSchema, input);
export const parseCallId = (input: unknown): Result<CallId, ParseError> => parseWith(CallIdSchema, input);
export const parseDecisionId = (input: unknown): Result<DecisionId, ParseError> => parseWith(DecisionIdSchema, input);
