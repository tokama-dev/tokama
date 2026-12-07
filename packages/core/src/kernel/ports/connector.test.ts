import { describe, expect, it } from "vitest";
import { collectConnectorAdapter, type ConnectorAdapter } from "./index.js";

const adapter = (): ConnectorAdapter => ({ kind: "connector", createConnector: () => ({ listTools: () => Promise.reject(new Error("unused")), callTool: () => Promise.reject(new Error("unused")) }) });

describe("collectConnectorAdapter", () => {
  it("finds the adapter among the exports and ignores every other export", () => {
    const found = adapter();
    expect(collectConnectorAdapter(["x", 3, null, { kind: "ai-cli" }, found])).toBe(found);
  });

  it("finds nothing in a build whose adapter was removed", () => {
    expect(collectConnectorAdapter(["x", { kind: "ai-cli" }])).toBeUndefined();
  });

  it("refuses two adapters", () => {
    expect(() => collectConnectorAdapter([adapter(), adapter()])).toThrow("Two connector adapters");
  });
});
