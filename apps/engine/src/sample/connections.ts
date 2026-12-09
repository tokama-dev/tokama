// The sample connections of the fake engine mode: they are not in connections.yaml, so a client
// cannot edit or remove them. Two have a listing and ticks, one has a listing that changed since the
// test before, one failed its Test, and the rest show a connection that was never tested.
import { CONNECTION_TYPE, type Connection } from "@tokama/core";

type SampleConnection = Omit<Connection, "usedBy">;

const untested = (id: string, name: string): SampleConnection => ({
  id: id as SampleConnection["id"],
  name,
  type: CONNECTION_TYPE,
  transport: { kind: "stdio", command: "sample-mcp", args: [id], env: {}, secretEnv: [] },
  tools: [],
  ticked: [],
  sample: true,
});

const at = Date.UTC(2026, 11, 7, 9, 30);

export const sampleConnections: readonly SampleConnection[] = [
  {
    id: "app-insights-prod" as SampleConnection["id"],
    name: "App Insights · Northwind prod",
    type: CONNECTION_TYPE,
    transport: { kind: "http", url: "https://mcp.example.com/app-insights", secretHeaders: [{ name: "X-Api-Key", hasSecret: true }] },
    account: "read-only",
    tools: [
      { name: "query-logs", description: "Run a read-only query over the application logs of one resource.", readHint: true },
      { name: "list-metrics", description: "List the metrics a resource reports.", readHint: true },
      { name: "slow-traces", description: "Find the slowest traces in a time range.", readHint: true },
      { name: "purge-data", description: "Delete stored telemetry before a date." },
    ],
    ticked: ["query-logs", "list-metrics", "slow-traces"],
    tested: { at, ok: true, tookMs: 820 },
    sample: true,
  },
  {
    id: "postgres-prod" as SampleConnection["id"],
    name: "Postgres · Northwind prod",
    type: CONNECTION_TYPE,
    transport: { kind: "stdio", command: "postgres-mcp", args: ["--database", "orders-api"], env: { PGSSLMODE: "require" }, secretEnv: [{ name: "PGPASSWORD", hasSecret: true }] },
    localAiOnly: true,
    tools: [
      { name: "query", description: "Run one SQL statement.", readHint: true },
      { name: "list-tables", description: "List the tables of the database.", readHint: true },
      { name: "execute", description: "Run a statement that changes data." },
    ],
    ticked: ["query", "list-tables"],
    tested: { at, ok: true, tookMs: 1500 },
    sample: true,
  },
  untested("postgres-staging", "Postgres · staging"),
  {
    ...untested("azure-prod", "Azure · prod"),
    // A failed Test, in the words and the one line the engine gives for a server that exits.
    tested: {
      at,
      ok: false,
      tookMs: 1200,
      reason: "The server exited with code 1 before it answered.",
      output: "Error: connect ECONNREFUSED 10.0.4.12:5432\n    at TCPConnectWrap.afterConnect (node:net:1555:16)",
    },
  },
  {
    ...untested("grafana-prod", "Grafana · prod"),
    // A changed listing: the last Test found a tool that was not there before, and a ticked tool that is gone.
    transport: { kind: "http", url: "https://mcp.example.com/grafana", secretHeaders: [{ name: "Authorization", hasSecret: true }] },
    tools: [
      { name: "search-dashboards", description: "Find dashboards by title or tag.", readHint: true },
      { name: "query-panel", description: "Run the query behind one dashboard panel.", readHint: true },
      { name: "explore-logs", description: "Search the log stream of one data source.", readHint: true },
    ],
    ticked: ["search-dashboards", "query-panel"],
    newTools: ["explore-logs"],
    goneTools: ["export-dashboard"],
    tested: { at, ok: true, tookMs: 640 },
  },
];
