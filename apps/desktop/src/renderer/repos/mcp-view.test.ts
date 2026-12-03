import { describe, expect, it } from "vitest";
import { nameList, serverCount, serversText, shownName } from "./mcp-view.js";

describe("shownName", () => {
  it("keeps a name of up to 24 characters whole", () => {
    expect(shownName("sql")).toEqual({ full: "sql", text: "sql", cut: false });
    expect(shownName("a".repeat(24))).toMatchObject({ text: "a".repeat(24), cut: false });
  });

  it("cuts a longer name after 24 characters with …, and keeps the whole name", () => {
    expect(shownName("orders-reporting-warehouse-sync")).toEqual({ full: "orders-reporting-warehouse-sync", text: "orders-reporting-warehou…", cut: true });
    expect(shownName("a".repeat(25)).text).toBe(`${"a".repeat(24)}…`);
  });

  it("never splits a character that takes two UTF-16 units", () => {
    expect(shownName(`${"a".repeat(23)}😀😀`).text).toBe(`${"a".repeat(23)}😀…`);
  });

  it("replaces control, bidi and zero-width characters, also in the whole name", () => {
    expect(shownName("sql‮gol\u0007​")).toEqual({ full: "sql�gol��", text: "sql�gol��", cut: false });
  });

  it("leaves markup as the text it is", () => {
    expect(shownName("<b>sql</b>").text).toBe("<b>sql</b>");
  });
});

describe("nameList", () => {
  it("shows four names and counts the rest, with the ones the engine did not list", () => {
    expect(nameList(["a", "b", "c"])).toMatchObject({ rest: 0 });
    expect(nameList(["a", "b", "c", "d", "e", "f"]).shown.map((name) => name.full)).toEqual(["a", "b", "c", "d"]);
    expect(nameList(["a", "b", "c", "d", "e", "f"]).rest).toBe(2);
    expect(nameList(["a", "b", "c", "d"], 5).rest).toBe(5);
    expect(nameList(["a", "b", "c", "d", "e"], 4).rest).toBe(5);
  });
});

describe("counts", () => {
  it("adds the names the engine did not list", () => {
    expect(serverCount({ names: ["a", "b"], more: 7 })).toBe(9);
  });

  it("says server or servers", () => {
    expect(serversText(1)).toBe("1 MCP server");
    expect(serversText(2)).toBe("2 MCP servers");
  });
});
