// What a workflow's connections say in New work and in the work list: each by name with its labels,
// why one cannot be used yet, and the short note a row carries. Plain functions of the setup.
import type { ConnectionSummary, WorkflowSummary } from "@tokama/core";

/** One connection the workflow uses, as New work draws it. */
export interface ConnectionLine {
  readonly id: string;
  readonly name: string;
  /** "read tools only" once tools are ticked, "read-only account" only when the person said so, "local AI only" when its switch is on. Never the bare "read-only". */
  readonly labels: readonly string[];
  /** Why the workflow cannot start with this connection yet; Start waits. */
  readonly problem?: string;
}

/** The labels of a connection, in the order of the board. */
export function connectionLabels(connection: Pick<ConnectionSummary, "ticked" | "account" | "localAiOnly">): string[] {
  return [...((connection.ticked?.length ?? 0) > 0 ? ["read tools only"] : []), ...(connection.account === "read-only" ? ["read-only account"] : []), ...(connection.localAiOnly === true ? ["local AI only"] : [])];
}

/** The engine's words for a connection this computer does not have (it puts the same sentence among the workflow's warnings). */
export const notSetUp = (workflowName: string, id: string): string => `${workflowName} uses the connection '${id}', which is not set up on this computer.`;

/** The connections of the workflow, in its order, each by the name the setup gives it. */
export function connectionLines(workflow: Pick<WorkflowSummary, "name" | "connections">, connections: readonly ConnectionSummary[]): ConnectionLine[] {
  const seen = new Set<string>();
  return workflow.connections.flatMap((use): ConnectionLine[] => {
    if (seen.has(use.connectionId)) return [];
    seen.add(use.connectionId);
    const connection = connections.find((candidate) => candidate.id === use.connectionId);
    if (connection === undefined) return [{ id: use.connectionId, name: use.connectionId, labels: [], problem: notSetUp(workflow.name, use.connectionId) }];
    const ticked = (connection.ticked?.length ?? 0) > 0;
    return [{ id: connection.id, name: connection.name, labels: connectionLabels(connection), ...(!ticked && { problem: `Tick at least one tool of ${connection.name} first.` }) }];
  });
}

/** "read tools only · 2 connections" for a row of an item with no repo; undefined when the workflow uses no connection. */
export function connectionNote(workflow: Pick<WorkflowSummary, "name" | "connections"> | undefined, connections: readonly ConnectionSummary[] | undefined): string | undefined {
  if (workflow === undefined || workflow.connections.length === 0) return undefined;
  const lines = connectionLines(workflow, connections ?? []);
  const count = lines.length === 1 ? "1 connection" : `${lines.length} connections`;
  return lines.every((line) => line.labels.includes("read tools only")) ? `read tools only · ${count}` : count;
}
