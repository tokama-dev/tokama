import type { ConnectionSummary } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { connectionLabels, connectionLines, connectionNote } from "./connections.js";

const connections = [
  { id: "app-insights-prod", name: "App Insights · Northwind prod", type: "MCP server", account: "read-only", ticked: ["query-logs"] },
  { id: "postgres-prod", name: "Postgres · Northwind prod", type: "MCP server", ticked: ["query"], localAiOnly: true },
  { id: "grafana-prod", name: "Grafana · prod", type: "MCP server" },
] as unknown as ConnectionSummary[];
const uses = (...ids: string[]) => ({ name: "Investigate incident", connections: ids.map((connectionId) => ({ connectionId, access: "query" })) }) as never;

describe("connectionLabels", () => {
  it("says 'read tools only' for ticked tools, 'read-only account' only when the person said so, and 'local AI only' for the switch", () => {
    expect(connectionLabels(connections[0]!)).toEqual(["read tools only", "read-only account"]);
    expect(connectionLabels(connections[1]!)).toEqual(["read tools only", "local AI only"]);
  });

  it("says nothing for a connection with no tick, and never the bare 'read-only'", () => {
    expect(connectionLabels(connections[2]!)).toEqual([]);
    for (const connection of connections) expect(connectionLabels(connection)).not.toContain("read-only");
  });
});

describe("connectionLines", () => {
  it("lists each connection once, in the workflow's order, by the name the setup gives it", () => {
    const lines = connectionLines(uses("postgres-prod", "app-insights-prod", "postgres-prod"), connections);
    expect(lines.map((line) => line.name)).toEqual(["Postgres · Northwind prod", "App Insights · Northwind prod"]);
    expect(lines.every((line) => line.problem === undefined)).toBe(true);
  });

  it("says a connection with no tool ticked is not ready, by its name", () => {
    expect(connectionLines(uses("grafana-prod"), connections)).toEqual([{ id: "grafana-prod", name: "Grafana · prod", labels: [], problem: "Tick at least one tool of Grafana · prod first." }]);
  });

  it("says a connection that is not in the setup is not set up on this computer, in the engine's words", () => {
    expect(connectionLines(uses("azure-prod"), connections)).toEqual([
      { id: "azure-prod", name: "azure-prod", labels: [], problem: "Investigate incident uses the connection 'azure-prod', which is not set up on this computer." },
    ]);
  });
});

describe("connectionNote", () => {
  it("is the row's note: 'read tools only' while every connection has ticked tools, and the count", () => {
    expect(connectionNote(uses("app-insights-prod", "postgres-prod"), connections)).toBe("read tools only · 2 connections");
    expect(connectionNote(uses("postgres-prod"), connections)).toBe("read tools only · 1 connection");
  });

  it("is only the count when a connection has no tick, and nothing without connections", () => {
    expect(connectionNote(uses("app-insights-prod", "grafana-prod"), connections)).toBe("2 connections");
    expect(connectionNote(uses(), connections)).toBeUndefined();
    expect(connectionNote(undefined, connections)).toBeUndefined();
    expect(connectionNote(uses("grafana-prod"), undefined)).toBe("1 connection");
  });
});
