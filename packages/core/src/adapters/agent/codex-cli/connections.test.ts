import { describe, expect, it } from "vitest";
import type { ConnectionHandOver } from "../../../kernel/ports/index.js";
import { Secret } from "../../../kernel/secrets/index.js";
import { buildArgs } from "./args.js";
import { connectionTables, usable, withPlainEnv } from "./connections.js";
import { hideSecrets } from "./mcp-servers.js";

const MARKER = "marker-4c9e71d2a5b8";
const orders: ConnectionHandOver = { id: "orders-api", server: { transport: "stdio", command: "orders-mcp", args: ["--read-only"], env: { REGION: "eu-north" }, secrets: { ORDERS_DB_PASSWORD: new Secret(`${MARKER}-db`) } }, tools: ["get_order", "list_orders"] };
const northwind: ConnectionHandOver = { id: "northwind-prod", server: { transport: "http", url: "https://northwind.example.test/mcp", secrets: { Authorization: new Secret(`Bearer ${MARKER}-http`) } }, tools: ["search"] };

/** The argv the runtime builds for these connections, with the person's config off. */
function argvOf(connections: readonly ConnectionHandOver[]): string[] {
  const tables = connectionTables(usable(connections));
  const hidden = hideSecrets(tables.servers, new Set());
  const built = buildArgs({ model: "gpt-6.2-sol", prompt: "p", cwd: "/work/repo", limits: { edit: false, shell: true, web: false, mcp: true } }, { ownSetup: false, mcp: { servers: withPlainEnv(hidden.servers, tables.plainEnv), approve: [], disable: [], hide: Object.keys(hidden.env) } });
  if (!built.ok) throw new Error(built.error);
  return built.value;
}
const settingOf = (argv: readonly string[], key: string) => argv.find((word) => word.startsWith(`${key}=`));

describe("connection tables", () => {
  it("allows only the tools of each connection and approves them without a question", () => {
    const table = settingOf(argvOf([orders, northwind]), "mcp_servers") ?? "";
    expect(table).toContain('"orders-api"={"command"="orders-mcp","args"=["--read-only"],"enabled_tools"=["get_order","list_orders"],"env_vars"=["ORDERS_DB_PASSWORD"],"env"={"REGION"="eu-north"},"default_tools_approval_mode"="approve"}');
    expect(table).toContain('"northwind-prod"={"url"="https://northwind.example.test/mcp","enabled_tools"=["search"],"env_http_headers"={"Authorization"="TOKAMA_MCP_H_0"},"default_tools_approval_mode"="approve"}');
  });

  it("never writes a connection with no allowed tool", () => {
    const argv = argvOf([{ ...orders, tools: [] }, northwind]);
    expect(settingOf(argv, "mcp_servers")).not.toContain("orders-api");
    expect(argv.join(" ")).not.toContain("orders-mcp");
    expect(usable([{ ...orders, tools: [] }])).toEqual([]);
    expect(settingOf(argvOf([{ ...orders, tools: [] }]), "mcp_servers")).toBeUndefined();
  });

  it("keeps every secret value out of the argument list and hides the variable names from the agent's commands", () => {
    const argv = argvOf([orders, northwind]);
    expect(JSON.stringify(argv)).not.toContain(MARKER);
    expect(settingOf(argv, "shell_environment_policy.exclude")).toBe('shell_environment_policy.exclude=["ORDERS_DB_PASSWORD","TOKAMA_MCP_H_0"]');
  });

  it("gives every secret text, plain and as it stands in a JSON string, to the scrub set", () => {
    const tricky: ConnectionHandOver = { ...orders, server: { ...orders.server, secrets: { ORDERS_DB_PASSWORD: new Secret('pa"ss\\word') } } as ConnectionHandOver["server"] };
    const { secretTexts } = connectionTables([tricky]);
    expect([...secretTexts].sort()).toEqual(['pa"ss\\word', 'pa\\"ss\\\\word'].sort());
  });

  it("lets a secret win over a plain value of the same name", () => {
    const clash: ConnectionHandOver = { ...orders, server: { ...orders.server, env: { ORDERS_DB_PASSWORD: "plain" } } as ConnectionHandOver["server"] };
    expect(connectionTables([clash]).plainEnv["orders-api"]).toEqual({});
  });

  it("keeps a connection named __proto__ as a name like any other", () => {
    const table = settingOf(argvOf([{ ...northwind, id: "__proto__" }]), "mcp_servers") ?? "";
    expect(table).toContain('"__proto__"={"url"=');
  });
});
