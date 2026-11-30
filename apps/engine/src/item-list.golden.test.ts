import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { boardCounts, listPage } from "./item-list.js";
import { answers, fixtureItems, type Golden } from "./testing/list-fixture.js";

// The golden file holds what the SQLite list answered for these requests before it was removed:
// 1,500 finished items, the sample items and edge items, first pages, walks to the last page, counts.
const golden = JSON.parse(readFileSync(new URL("./item-list.golden.json", import.meta.url), "utf8")) as Golden;
// The SQLite list counted a stopped item as done, and the golden file says so: the stopped fixture
// items stand in as done ones here. The stopped group has its own tests in item-list.test.ts.
const items = fixtureItems().map((item) => (item.state === "stopped" ? { ...item, state: "done" as const } : item));

describe("the work list over the fixture items", () => {
  const actual = answers(
    items,
    (query, names) => listPage(items, query, names),
    // The golden rows have no stopped counts; with no stopped item they are always 0.
    (firstDay, budget) =>
      boardCounts(items, firstDay, budget).map(({ stopped, stoppedOnDisk, ...row }) => {
        expect(stopped).toBe(0);
        expect(stoppedOnDisk).toBe(0);
        return row;
      }) as never,
  );

  it("answers the first page of each request as the SQLite list did", () => {
    expect(golden.pages.length).toBeGreaterThan(100);
    expect(actual.pages).toEqual(golden.pages);
  });

  it("walks each request from the first page to the last as the SQLite list did", () => {
    expect(golden.walks.some((walk) => walk.pages > 100)).toBe(true);
    expect(actual.walks).toEqual(golden.walks);
  });

  it("counts as the SQLite list did", () => {
    expect(golden.counts.length).toBeGreaterThan(5);
    expect(actual.counts).toEqual(golden.counts);
  });

  it("makes a cursor of the last row shown, and reads any other text as no cursor", () => {
    const first = listPage(items, { group: "done", limit: 3 });
    const last = items.find((item) => item.id === first.ids[2])!;
    expect(first.nextCursor).toBe(`${last.createdAt}:${last.id}`);
    const second = listPage(items, { group: "done", limit: 3, before: first.nextCursor! });
    expect(second.ids.some((id) => first.ids.includes(id))).toBe(false);
    for (const before of ["", "abc", "1:", `${last.createdAt}:item_x`, `${last.createdAt} :${last.id}`, `${last.createdAt}:${last.id}\n`, "x'; DROP TABLE list_items; --"])
      expect(listPage(items, { group: "done", limit: 3, before }).ids, before).toEqual(first.ids);
  });
});
